import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { start, get } from "./helpers.ts";
import { createApp } from "../lib/app.ts";
import {
  checkTargets,
  mergeAnnotations,
  readModelXml,
  type AnnotationFile,
} from "../lib/annotation-files.ts";
import { parseMetadata } from "../lib/metadata.ts";
import { emitV2 } from "../lib/emit-v2.ts";
import { shapeOf } from "../lib/persistence.ts";

const fixture = (name: string) =>
  path.join(import.meta.dirname, "fixtures", name);
const V2_MODEL = fixture("VanSrvV2");
const V4_MODEL = fixture("VanSrvV4");
const EDM_V4 = "http://docs.oasis-open.org/odata/ns/edm";
const EDMX_V4 = "http://docs.oasis-open.org/odata/ns/edmx";

// A $metadata document, every element an array, namespace prefixes kept
type El = Record<string, El[] | string>;
const parse = (xml: string) =>
  new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    isArray: (name, jpath, isLeaf, isAttribute) => !isAttribute,
  }).parse(xml) as El;
const children = (el: El, tag: string) => (el[tag] || []) as El[];
const edmxOf = (doc: El) => children(doc, "edmx:Edmx")[0];
const references = (doc: El) => children(edmxOf(doc), "edmx:Reference");
const includes = (doc: El) =>
  references(doc).flatMap((r) => children(r, "edmx:Include"));
// The schema with the entity container, and its blocks by target
const containerSchema = (doc: El) =>
  children(children(edmxOf(doc), "edmx:DataServices")[0], "Schema").find(
    (s) => children(s, "EntityContainer").length,
  )!;
const blocks = (doc: El, target: string) =>
  children(containerSchema(doc), "Annotations").filter(
    (b) => b.Target === target,
  );
// The terms set on the target, by term, from every block on it
const termsOn = (doc: El, target: string): Record<string, El> =>
  Object.fromEntries(
    blocks(doc, target).flatMap((b) =>
      children(b, "Annotation").map((a) => [a.Term as string, a]),
    ),
  );

// An edmx 4.0 annotation file around the blocks, with the references given
const annotationFile = (blocksXml: string, refs = "") =>
  `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="${EDMX_V4}">
${refs}  <edmx:DataServices>
    <Schema Namespace="local" xmlns="${EDM_V4}">
${blocksXml}
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>
`;
const reference = (namespace: string, alias: string) =>
  `  <edmx:Reference Uri="${alias}.xml">
    <edmx:Include Namespace="${namespace}" Alias="${alias}"/>
  </edmx:Reference>
`;
const COMMON = "com.sap.vocabularies.Common.v1";
// A block setting Common.Label on the target
const label = (target: string, value: string, qualifier = "") =>
  `      <Annotations Target="${target}">
        <Annotation Term="Common.Label"${qualifier && ` Qualifier="${qualifier}"`} String="${value}"/>
      </Annotations>`;
const v4Metadata = fs.readFileSync(path.join(V4_MODEL, "metadata.xml"), "utf8");
const merge = (...files: string[]) =>
  mergeAnnotations(
    v4Metadata,
    files.map((xml, i): AnnotationFile => ({ name: `f${i}.xml`, xml })),
  );

describe("annotation files", () => {
  describe("a V2 document with a VAN file", () => {
    let s: Awaited<ReturnType<typeof start>>;
    let v2: El;
    let v4: El;
    const logged: string[] = [];
    before(async () => {
      s = await start(V2_MODEL, { log: (m) => logged.push(m) });
      v2 = parse((await get(`${s.v2}/$metadata`)).body as string);
      v4 = parse((await get(`${s.v4}/$metadata`)).body as string);
    });
    after(() => s.close());

    it("serves the file's blocks in the V2 $metadata, in V4's namespace, in the container's schema", () => {
      const [block] = blocks(v2, "ZFLIGHT_SRV.Flight");
      assert.ok(block, "the SAP.Flight block, its target rewritten");
      assert.equal(block.xmlns, EDM_V4);
      assert.deepEqual(
        children(block, "Annotation").map((a) => a.Term),
        ["UI.LineItem", "UI.SelectionFields"],
      );
    });

    it("rewrites targets written with the service's alias", () => {
      for (const doc of [v2, v4])
        for (const b of children(containerSchema(doc), "Annotations"))
          assert.doesNotMatch(b.Target as string, /^SAP\./);
      assert.ok(termsOn(v2, "ZFLIGHT_SRV.Flight/Price")["Common.Label"]);
    });

    it("adds the file's references once, in V4's edmx namespace, without the service's own", () => {
      const v2Refs = references(v2);
      assert.deepEqual(
        includes(v2).map(
          (i) => `${i.Namespace as string} ${i.Alias as string}`,
        ),
        [
          `${COMMON} SAP__common`,
          "com.sap.vocabularies.UI.v1 UI",
          // A second alias for a namespace metadata.xml has: as Gateway writes them
          `${COMMON} Common`,
        ],
      );
      for (const ref of v2Refs) assert.equal(ref["xmlns:edmx"], EDMX_V4);
    });

    it("replaces metadata.xml's annotation the file sets too", () => {
      const carrier = termsOn(v2, "ZFLIGHT_SRV.Flight/CarrierID");
      assert.equal(carrier["Common.Label"].String, "Airline");
      assert.equal(carrier["SAP__common.Label"], undefined);
      assert.ok(carrier["Common.Text"]);
      // The block keeps what the file doesn't set
      const connection = termsOn(v2, "ZFLIGHT_SRV.Flight/ConnectionID");
      assert.equal(connection["Common.Label"].String, "Flight number");
      assert.equal(connection["SAP__common.Label"], undefined);
      assert.equal(connection["SAP__common.Heading"].String, "Conn.");
    });

    it("carries the blocks into the generated V4 $metadata", () => {
      assert.ok(termsOn(v4, "ZFLIGHT_SRV.Flight")["UI.LineItem"]);
      assert.equal(
        termsOn(v4, "ZFLIGHT_SRV.Flight/CarrierID")["Common.Label"].String,
        "Airline",
      );
      assert.ok(
        includes(v4).some((i) => i.Alias === "UI"),
        "the UI vocabulary is referenced",
      );
    });

    it("doesn't derive an annotation from sap: attributes that the file sets", () => {
      const flight = children(containerSchema(v4), "EntityType").find(
        (t) => t.Name === "Flight",
      )!;
      const price = children(flight, "Property").find(
        (p) => p.Name === "Price",
      )!;
      const terms = children(price, "Annotation").map((a) => a.Term);
      assert.ok(!terms.includes("SAP__common.Label"), terms.join());
      // One it doesn't set still is
      assert.ok(terms.includes("Measures.ISOCurrency"), terms.join());
    });

    it("logs each file, and the targets metadata.xml doesn't have", () => {
      assert.ok(
        logged.includes(
          "  annotations: ZFLIGHT_SRV_VAN.xml (5 targets, 2 overriding metadata.xml)",
        ),
        logged.join("\n"),
      );
      assert.ok(
        logged.some((l) =>
          /annotations\/ZFLIGHT_SRV_VAN\.xml: 1 target .*ZFLIGHT_SRV\.OldFlight\/Seats/.test(
            l,
          ),
        ),
        logged.join("\n"),
      );
    });

    it("serves the data as before", async () => {
      assert.equal((await get(`${s.v2}/FlightSet`)).status, 200);
      assert.equal((await get(`${s.v4}/FlightSet`)).status, 200);
    });

    it("leaves the shape persistence compares unchanged", () => {
      const plain = parseMetadata(
        fs.readFileSync(path.join(V2_MODEL, "metadata.xml"), "utf8"),
      );
      assert.deepEqual(shapeOf(s.model), shapeOf(plain));
    });
  });

  describe("a V4 document with an annotation file", () => {
    let s: Awaited<ReturnType<typeof start>>;
    let v2: El;
    let v4: El;
    before(async () => {
      s = await start(V4_MODEL);
      v2 = parse((await get(`${s.v2}/$metadata`)).body as string);
      v4 = parse((await get(`${s.v4}/$metadata`)).body as string);
    });
    after(() => s.close());

    it("serves the blocks in the V4 $metadata, the file winning over a schema-alias target", () => {
      assert.ok(termsOn(v4, "com.example.van.Order")["UI.LineItem"]);
      assert.equal(
        termsOn(v4, "com.example.van.Order/Customer")["Common.Label"].String,
        "Customer",
      );
      assert.deepEqual(blocks(v4, "SAP__self.Order/Customer"), []);
    });

    it("doesn't repeat a reference metadata.xml has", () => {
      assert.deepEqual(
        includes(v4).map((i) => i.Alias),
        ["Common", "UI"],
      );
    });

    it("carries the blocks into the generated V2 $metadata", () => {
      const [block] = blocks(v2, "com.example.van.Order");
      assert.equal(block.xmlns, EDM_V4);
      assert.ok(termsOn(v2, "com.example.van.Order")["UI.LineItem"]);
    });
  });

  describe("without annotation files", () => {
    it("serves metadata.xml byte for byte", async () => {
      const model = fixture("SapAnnotationsV2");
      const text = fs.readFileSync(path.join(model, "metadata.xml"), "utf8");
      assert.equal(readModelXml(model).xml, text);
      const s = await start(model);
      assert.equal((await get(`${s.v2}/$metadata`)).body, text);
      await s.close();
    });

    it("and with an annotations/ folder holding none", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "van-"));
      try {
        fs.cpSync(fixture("SapAnnotationsV2"), dir, { recursive: true });
        fs.mkdirSync(path.join(dir, "annotations"));
        fs.writeFileSync(path.join(dir, "annotations", "notes.txt"), "x");
        const text = fs.readFileSync(path.join(dir, "metadata.xml"), "utf8");
        assert.deepEqual(readModelXml(dir), { xml: text, files: [] });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("merging", () => {
    const labels = (xml: string, target: string) =>
      blocks(parse(xml), target).flatMap((b) =>
        children(b, "Annotation").map((a) =>
          a.Qualifier
            ? `${a.Qualifier as string}:${a.String as string}`
            : a.String,
        ),
      );

    it("applies files in name order, a later one winning", () => {
      const { xml, files } = merge(
        annotationFile(label("com.example.van.Order/Note", "first")),
        annotationFile(label("com.example.van.Order/Note", "second")),
      );
      assert.deepEqual(labels(xml, "com.example.van.Order/Note"), ["second"]);
      assert.deepEqual(
        files.map((f) => f.name),
        ["f0.xml", "f1.xml"],
      );
    });

    it("tells annotations apart by qualifier", () => {
      const { xml, files } = merge(
        annotationFile(
          label("com.example.van.Order/Customer", "short", "Short"),
        ),
      );
      assert.deepEqual(labels(xml, "SAP__self.Order/Customer"), [
        "Customer (metadata)",
      ]);
      assert.equal(files[0].overriding, 0);
    });

    it("reads a UTF-16 file, as PowerShell's > writes it", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "van-"));
      try {
        fs.cpSync(V4_MODEL, dir, { recursive: true });
        const text = annotationFile(label("SAP__self.Order/Note", "Note"));
        fs.writeFileSync(
          path.join(dir, "annotations", "utf16.xml"),
          Buffer.concat([
            Buffer.from([0xff, 0xfe]),
            Buffer.from(text.replace("utf-8", "utf-16"), "utf16le"),
          ]),
        );
        const { xml } = readModelXml(dir);
        // The schema's alias resolved, as for the service's
        assert.deepEqual(labels(xml, "com.example.van.Order/Note"), ["Note"]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("metadata.xml on one line", () => {
    // Every kind of element a target can name
    const oneLine = `<?xml version="1.0" encoding="utf-8"?><edmx:Edmx Version="4.0" xmlns:edmx="${EDMX_V4}"><edmx:DataServices><Schema Namespace="N" Alias="A" xmlns="${EDM_V4}"><EnumType Name="Color"><Member Name="Red" Value="1"/></EnumType><ComplexType Name="Address"><Property Name="City" Type="Edm.String"/></ComplexType><EntityType Name="Order"><Key><PropertyRef Name="ID"/></Key><Property Name="ID" Type="Edm.Int32" Nullable="false"/><Property Name="Color" Type="N.Color"/><NavigationProperty Name="Parent" Type="N.Order"/></EntityType><Action Name="Approve" IsBound="true"><Parameter Name="it" Type="N.Order"/></Action><Action Name="Reset"/><EntityContainer Name="C"><EntitySet Name="Orders" EntityType="N.Order"/><ActionImport Name="Reset" Action="N.Reset"/></EntityContainer><Annotations Target="A.Order/ID"><Annotation Term="Org.OData.Core.V1.Description" String="metadata"/></Annotations></Schema></edmx:DataServices></edmx:Edmx>`;
    const description = (target: string, value: string) =>
      `<Annotations Target="${target}"><Annotation Term="Org.OData.Core.V1.Description" String="${value}"/></Annotations>`;

    it("gets the blocks in its container's schema, and loses the ones they replace", () => {
      const { xml } = mergeAnnotations(oneLine, [
        {
          name: "f.xml",
          xml: annotationFile(description("N.Order/ID", "file")),
        },
      ]);
      const terms = termsOn(parse(xml), "N.Order/ID");
      assert.equal(terms["Org.OData.Core.V1.Description"].String, "file");
      assert.deepEqual(blocks(parse(xml), "A.Order/ID"), []);
      parseMetadata(xml);
    });

    it("warns about the targets it doesn't have, whatever their kind", () => {
      const known = [
        "N.Color",
        "N.Color/Red",
        "N.Address/City",
        "A.Order",
        "N.Order/Parent",
        "N.Approve(N.Order)",
        "N.Approve(N.Order)/it",
        "N.C",
        "N.C/Orders",
        "N.C/Reset",
      ];
      const unknown = [
        "N.Color/Blue",
        "N.Address/Street",
        "N.Order/Child",
        "N.Missing",
        "N.C/Customers",
        "Other.Type",
        "(odd)",
      ];
      const [warning, ...more] = checkTargets(parseMetadata(oneLine), [
        {
          name: "f.xml",
          xml: "",
          targets: [...known, ...unknown],
          overriding: 0,
        },
      ]);
      assert.deepEqual(more, []);
      assert.match(
        warning,
        /^annotations\/f\.xml: 7 targets .*N\.Color\/Blue, N\.Address\/Street, N\.Order\/Child, N\.Missing, N\.C\/Customers and 2 more$/,
      );
    });
  });

  describe("inline annotations in a V4 metadata.xml", () => {
    // An annotation written inside each kind of element that carries one, some a file sets
    const metadata = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="${EDMX_V4}">
  <edmx:Reference Uri="Common.xml">
    <edmx:Include Namespace="${COMMON}" Alias="Common"/>
  </edmx:Reference>
  <edmx:DataServices>
    <Schema Namespace="N" Alias="S" xmlns="${EDM_V4}">
      <EntityType Name="Order">
        <Key>
          <PropertyRef Name="ID"/>
        </Key>
        <Property Name="ID" Type="Edm.Int32" Nullable="false"/>
        <Property Name="Name" Type="Edm.String">
          <Annotation Term="Common.Label" String="Name (metadata)">
            <Annotation Term="Common.Heading" String="on the label"/>
          </Annotation>
          <Annotation Term="Common.Label" Qualifier="Short" String="Nm"/>
          <Annotation Term="Common.Heading" String="Name heading"/>
        </Property>
        <NavigationProperty Name="Parent" Type="N.Order">
          <Annotation Term="Common.Label" String="Parent (metadata)"/>
        </NavigationProperty>
        <Annotation Term="Common.Label" String="Order (metadata)"/>
      </EntityType>
      <Action Name="Approve" IsBound="true">
        <Parameter Name="it" Type="S.Order"/>
        <Parameter Name="Comment" Type="Edm.String">
          <Annotation Term="Common.Label" String="Comment (metadata)"/>
        </Parameter>
      </Action>
      <EntityContainer Name="C">
        <EntitySet Name="Orders" EntityType="N.Order">
          <Annotation Term="Common.Label" String="Orders (metadata)"/>
        </EntitySet>
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>
`;
    const file = annotationFile(
      [
        label("N.Order", "Order"),
        label("N.Order/Name", "Name"),
        label("N.Order/Parent", "Parent"),
        label("N.Approve(N.Order)/Comment", "Comment"),
        label("N.C/Orders", "Orders"),
      ].join("\n"),
    );
    const { xml, files } = mergeAnnotations(metadata, [
      { name: "f.xml", xml: file },
    ]);
    const doc = parse(xml);
    const schema = containerSchema(doc);
    const order = children(schema, "EntityType")[0];
    const named = (els: El[], name: string) =>
      els.find((e) => e.Name === name)!;
    const inline = (el: El) =>
      children(el, "Annotation").map((a) =>
        [a.Term, a.Qualifier, a.String].filter(Boolean).join(" "),
      );

    it("drops those a file sets, on every kind of element", () => {
      assert.deepEqual(inline(order), []);
      assert.deepEqual(
        inline(named(children(order, "NavigationProperty"), "Parent")),
        [],
      );
      const action = children(schema, "Action")[0];
      assert.deepEqual(
        inline(named(children(action, "Parameter"), "Comment")),
        [],
      );
      const set = children(children(schema, "EntityContainer")[0], "EntitySet");
      assert.deepEqual(inline(named(set, "Orders")), []);
      assert.equal(files[0].overriding, 5);
    });

    it("keeps the others: another term, another qualifier", () => {
      assert.deepEqual(inline(named(children(order, "Property"), "Name")), [
        "Common.Label Short Nm",
        "Common.Heading Name heading",
      ]);
    });

    it("drops an annotation's own annotations with it", () => {
      assert.doesNotMatch(xml, /on the label/);
    });

    it("leaves one value for each, in V4 and in the generated V2", () => {
      const labels = (text: string) =>
        [...text.matchAll(/Term="Common\.Label" String="([^"]*)"/g)].map(
          ([, v]) => v,
        );
      const expected = ["Name", "Order", "Parent", "Comment", "Orders"];
      assert.deepEqual(labels(xml).sort(), [...expected].sort());
      const v2 = emitV2(parseMetadata(xml));
      assert.deepEqual(labels(v2).sort(), [...expected].sort());
    });
  });

  describe("SAP's catalog service", () => {
    const CATALOG = "/sap/opu/odata/IWFND/CATALOGSERVICE;v=2";
    const url = (base: string, name: string) =>
      `${base}${CATALOG}/Annotations(TechnicalName='${name}',Version='0001')/$value/`;

    it("serves annotations/<name>.xml as written, and logs it once", async () => {
      const logged: string[] = [];
      const s = await start(V2_MODEL, { log: (m) => logged.push(m) });
      const file = fs.readFileSync(
        path.join(V2_MODEL, "annotations", "ZFLIGHT_SRV_VAN.xml"),
        "utf8",
      );
      for (const name of ["ZFLIGHT_SRV_VAN", "zflight_srv_van"]) {
        const reply = await get(url(s.base, name));
        assert.equal(reply.status, 200);
        assert.match(reply.headers.get("content-type")!, /^application\/xml/);
        assert.equal(reply.body, file);
      }
      assert.deepEqual(
        logged.filter((l) => l.startsWith("catalog service")),
        [
          "catalog service: annotation file ZFLIGHT_SRV_VAN served from annotations/ZFLIGHT_SRV_VAN.xml",
        ],
      );
      await s.close();
    });

    it("reads the path as a browser may encode it, the keys in any order", async () => {
      const s = await start(V2_MODEL);
      const reply = await get(
        `${s.base}/sap/opu/odata/iwfnd/catalogservice;v=2/Annotations(Version=%270001%27,TechnicalName=%27ZFLIGHT_SRV_VAN%27)/%24value`,
      );
      assert.equal(reply.status, 200);
      assert.match(reply.body as string, /Alias="SAP"/);
      await s.close();
    });

    it("without the file, serves the V2 $metadata's annotations", async () => {
      const logged: string[] = [];
      const s = await start(fixture("AnnotationsV4"), {
        log: (m) => logged.push(m),
      });
      const reply = await get(url(s.base, "ZORDERS_VAN"));
      assert.equal(reply.status, 200);
      const doc = parse(reply.body as string);
      assert.equal(edmxOf(doc).Version, "4.0");
      const v2 = parse((await get(`${s.v2}/$metadata`)).body as string);
      // Every block, from every schema
      const targets = (d: El) =>
        children(children(edmxOf(d), "edmx:DataServices")[0], "Schema")
          .flatMap((schema) => children(schema, "Annotations"))
          .map((b) => b.Target);
      assert.ok(targets(doc).length > 0);
      assert.deepEqual(targets(doc), targets(v2));
      assert.deepEqual(
        includes(doc).map((i) => i.Alias),
        includes(v2).map((i) => i.Alias),
      );
      assert.ok(
        logged.includes(
          "catalog service: no annotations/ZORDERS_VAN.xml, annotation file ZORDERS_VAN served with the annotations of the V2 $metadata",
        ),
        logged.join("\n"),
      );
      await s.close();
    });

    it("answers nothing else of the catalog service", async () => {
      const s = await start(V2_MODEL);
      assert.equal(
        (await get(`${s.base}${CATALOG}/ServiceCollection`)).status,
        404,
      );
      await s.close();
    });
  });

  describe("a file that can't be merged stops the startup, naming it", () => {
    const fails = (xml: string, message: RegExp) =>
      assert.throws(() => merge(xml), {
        code: "ECONFIG",
        message,
      });

    it("not well-formed", () =>
      fails("<edmx:Edmx>", /^annotations\/f0\.xml isn't well-formed XML/));

    it("not an edmx document", () =>
      fails("<Annotations/>", /^annotations\/f0\.xml: no <edmx:Edmx>/));

    it("of another edmx version", () =>
      fails(
        annotationFile(label("x", "y")).replace(
          'Version="4.0"',
          'Version="1.0"',
        ),
        /^annotations\/f0\.xml: .*Version="4\.0", this one's is 1\.0/,
      ));

    it("without annotations", () =>
      fails(annotationFile(""), /^annotations\/f0\.xml: no <Annotations>/));

    it("an alias metadata.xml has for another namespace", () =>
      fails(
        annotationFile(
          label("com.example.van.Order", "x"),
          reference("com.example.other", "Common"),
        ),
        /^annotations\/f0\.xml: alias Common stands for com\.example\.other, but metadata\.xml has it for com\.sap\.vocabularies\.Common\.v1/,
      ));

    it("at server startup", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "van-"));
      try {
        fs.cpSync(V4_MODEL, dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "annotations", "bad.xml"), "<x>");
        assert.throws(
          () => createApp({ modelDir: dir, v4Path: "/v4", log: () => {} }),
          { code: "ECONFIG", message: /^annotations\/bad\.xml/ },
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

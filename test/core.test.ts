import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createService, type ServiceOptions } from "../lib/core.ts";
import { PO_MODEL, start } from "./helpers.ts";

const LIB = path.join(import.meta.dirname, "..", "lib");

// A folder's files, under a name of its own
const filesOf = (dir: string, name: string) =>
  Object.fromEntries(
    fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => path.join(d.parentPath, d.name))
      .map((f) => [
        `${name}/${path.relative(dir, f).split(path.sep).join("/")}`,
        fs.readFileSync(f, "utf8"),
      ]),
  );
const files = filesOf(PO_MODEL, "PO");
// With an operation, which the frozen copy has none of
const example = filesOf(
  path.join(LIB, "..", "examples", "PurchaseOrderSrv"),
  "PO",
);
const serve = (options: Partial<ServiceOptions> = {}) =>
  createService({
    files,
    modelDir: "PO",
    v2Path: "/odata/v2/T",
    v4Path: "/odata/v4/T",
    ...options,
  });

describe("odata-prova/core", () => {
  it("needs no Node module, nor what only Node has", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = fs.readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, "");
      assert.doesNotMatch(text, /\bBuffer\b/, file);
      if (!file.endsWith("model-files.ts"))
        assert.doesNotMatch(text, /\bprocess\./, file);
      for (const [, type, names, from] of text.matchAll(
        /^(?:import|export)\s+(type\s+)?([^;]*?)from\s+"([^"]+)";/gm,
      )) {
        const all = names.match(/^\{([^]*)\}\s*$/)?.[1].split(",");
        if (type || all?.every((n) => !n.trim() || /^\s*type\s/.test(n)))
          continue;
        if (from.startsWith(".")) visit(path.resolve(path.dirname(file), from));
        else assert.equal(from, "fast-xml-parser", file);
      }
    };
    visit(path.join(LIB, "core.ts"));
    assert.ok(seen.size > 40, `${seen.size} files`);
  });

  it("answers as the server does", async () => {
    const [service, server] = [await serve(), await start()];
    try {
      const batch = [
        "--b",
        "Content-Type: application/http",
        "",
        "GET PurchaseOrderSet?$top=1 HTTP/1.1",
        "Accept: application/json",
        "",
        "",
        "--b--",
        "",
      ].join("\r\n");
      for (const [method, url, body, headers] of [
        ["GET", "/odata/v4/T/"],
        ["GET", "/odata/v2/T/$metadata"],
        ["GET", "/odata/v4/T/$metadata"],
        ["GET", "/odata/v4/T/PurchaseOrderSet?$top=2&$count=true&$expand=*"],
        [
          "GET",
          "/odata/v2/T/PurchaseOrderSet?$filter=Status%20eq%20'Open'&$inlinecount=allpages",
        ],
        ["GET", "/odata/v4/T/PurchaseOrderSet?$top=1&$top=2"],
        ["GET", "/odata/v4/T/Nothing"],
        ["GET", "/odata/v4/T/PurchaseOrderSet?$filter=("],
        ["POST", "/odata/v4/T/PurchaseOrderSet", "{"],
        ["POST", "/odata/v4/T/PurchaseOrderSet"],
        [
          "POST",
          "/odata/v4/T/$batch",
          batch,
          { "content-type": "multipart/mixed;boundary=b" },
        ],
        [
          "POST",
          "/odata/v4/T/$batch",
          "{}",
          { "content-type": "application/json" },
        ],
      ] as [string, string, string?, Record<string, string>?][]) {
        const sent = {
          ...(body && { "content-type": "application/json" }),
          ...headers,
        };
        const mine = (await service.handle({
          method,
          url,
          body,
          headers: sent,
        }))!;
        const theirs = await fetch(server.base + url, {
          method,
          body,
          headers: sent,
        });
        const plain = (s: string) =>
          s.replace(/batchresponse_\w+/g, "B").replaceAll(server.base, "");
        assert.equal(mine.status, theirs.status, url);
        assert.equal(
          plain(String(mine.body ?? "")),
          plain(await theirs.text()),
          url,
        );
        assert.equal(
          plain(mine.headers["Content-Type"]),
          plain(theirs.headers.get("content-type")!),
          url,
        );
      }
    } finally {
      await server.close();
    }
  });

  it("only answers for its own paths, and without a body for HEAD", async () => {
    const { handle } = await serve();
    assert.equal(
      await handle({ method: "GET", url: "/odata/v4/Other/" }),
      undefined,
    );
    assert.equal(
      await handle({ method: "GET", url: "/odata/v4/Tea/" }),
      undefined,
    );
    const head = await handle({
      method: "HEAD",
      url: "/odata/v4/T/",
      headers: { "x-csrf-token": "Fetch" },
    });
    assert.equal(head!.headers["X-CSRF-Token"], "mock-csrf-token");
    assert.equal(head!.body, undefined);
  });

  it("runs handlers.js, and reads a config.json another folder's extends", async () => {
    const run = async (more: Record<string, string>) => {
      const { handle } = await serve({
        files: {
          ...example,
          "PO/data/PurchaseOrderSet.csv": files["PO/data/PurchaseOrderSet.csv"],
          ...more,
        },
      });
      const answer = await handle({
        method: "POST",
        url: "/odata/v4/T/PurchaseOrderSet('4500000001')/com.example.po.ApprovePurchaseOrder",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return [answer!.status, String(answer!.body)] as const;
    };
    const handler = (text: string) => ({
      "PO/handlers.js": `export default { operations: { ApprovePurchaseOrder({ fail }) { fail(409, "${text}"); } } };`,
    });
    assert.match((await run(handler("no")))[1], /"no"/);
    // The changed file, not the one imported before
    assert.match((await run(handler("never")))[1], /"never"/);
    const [status] = await run({
      "PO/config.json": '{"extends":"../shared/config.json"}',
      "shared/config.json":
        '{"operations":{"ApprovePurchaseOrder":{"fail":{"status":503}}}}',
    });
    assert.equal(status, 503);
  });

  it("names the file of a mistake, and warns of what's ignored", async () => {
    await assert.rejects(
      serve({ files: { ...files, "PO/config.json": "{" } }),
      /^Error: PO\/config\.json: /,
    );
    await assert.rejects(
      serve({ modelDir: "Nope" }),
      /no such file: Nope\/metadata\.xml/,
    );
    const { warnings } = await serve({
      files: { ...files, "PO/data/Typo.csv": "A\n1\n" },
    });
    assert.ok(
      warnings.includes("PO/data/Typo.csv: ignored, no entity set reads it"),
      warnings.join("\n"),
    );
  });

  it("tells what the metadata declares", async () => {
    const { model } = await serve({ files: example });
    const { namespace, name } = model.container;
    assert.equal(
      `${namespace}.${name}`,
      "com.example.po.PurchaseOrderSrv_Entities",
    );
    const type =
      model.entityTypes[model.entitySets.PurchaseOrderSet.entityType];
    assert.equal(type.properties.Supplier.name, "Supplier");
    for (const { targetType } of Object.values(type.navigations))
      assert.ok(model.entityTypes[targetType], targetType);
    assert.ok(
      model.operationViews["4.0"].bound.some(
        (op) => op.fullName === "com.example.po.ApprovePurchaseOrder",
      ),
    );
  });

  it("fills a property the data file has no column for, when asked to", async () => {
    const more = {
      "PO/metadata.xml": files["PO/metadata.xml"].replace(
        '<Property Name="Supplier"',
        '<Property Name="Terms" Type="Edm.String" MaxLength="20"/><Property Name="Supplier"',
      ),
    };
    const rows = async (fillColumns: boolean) => {
      const { handle } = await serve({
        files: { ...files, ...more },
        mockRows: 20,
        fillColumns,
      });
      const answer = await handle({
        method: "GET",
        url: "/odata/v4/T/PurchaseOrderSet?$select=Terms,Supplier",
      });
      return (
        JSON.parse(String(answer!.body)) as { value: Record<string, unknown>[] }
      ).value;
    };
    const [without, filled] = [await rows(false), await rows(true)];
    assert.ok(without.every((row) => row.Terms === null));
    assert.ok(filled.every((row) => row.Terms));
    assert.deepEqual(
      filled.map((r) => r.Supplier),
      without.map((r) => r.Supplier),
    );
  });
});

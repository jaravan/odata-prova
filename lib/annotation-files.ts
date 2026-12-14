// The annotation files of a model folder (annotations/*.xml): edmx documents with
// <Annotations> blocks, such as the VAN annotation file of a Gateway service, which the Fiori
// generator puts next to metadata.xml. Their blocks are merged into metadata.xml's text
// before it is parsed, so everything after sees one document: the $metadata served on both
// protocols carries them, and the server reads them as it reads metadata.xml's own (see
// parseComputed in metadata.ts). For each file, in name order:
// - its <edmx:Reference> includes are added before <edmx:DataServices>, less those
//   metadata.xml (or an earlier file) already has, and less the one naming the service
//   itself (<edmx:Include Namespace="ZSFLIGHT_SRV" Alias="SAP"/>): a target written with
//   that alias (SAP.Flight/Carrier), or with a <Schema Alias> of metadata.xml, is rewritten
//   to the schema's namespace (UI5's V2 model resolves only the aliases of references)
// - its blocks go at the end of the <Schema> holding the <EntityContainer>, in V4's edm
//   namespace (UI5's V2 model reads blocks in that namespace only)
// - an <Annotation> it sets (same target, term and qualifier) replaces metadata.xml's, in a
//   block or written inline on the element, and a later file's an earlier file's, as on SAP
//   the VAN wins over $metadata

import fs from "node:fs";
import path from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { inlineAnnotationsIn } from "./annotations-v2.ts";
import { configError } from "./config.ts";
import { readMetadata } from "./metadata.ts";
import type { Model } from "./model.ts";

const EDM_V4 = "http://docs.oasis-open.org/odata/ns/edm";
const EDMX_V4 = "http://docs.oasis-open.org/odata/ns/edmx";
const FOLDER = "annotations";

export interface AnnotationFile {
  name: string;
  xml: string;
}

// What a file added, for the startup log and checkTargets
export interface MergedFile {
  name: string;
  // Its text as read, for the catalog service (see catalogAnnotations)
  xml: string;
  // The targets of its blocks, rewritten as merged
  targets: string[];
  // metadata.xml's annotations it replaced
  overriding: number;
}

// What checkFile reads of a file, the parser's result being untyped
interface EdmxDocument {
  Edmx?: {
    Version?: string;
    DataServices?: { Schema?: { Annotations?: unknown[] }[] };
  };
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  removeNSPrefix: true,
  isArray: (name, jpath, isLeaf, isAttribute) =>
    !isAttribute && ["Schema", "Annotations"].includes(name),
});

// An element's start or end tag (with its attributes), or a comment, processing instruction
// or CDATA section, which are skipped
const TAG =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;

// Matches the tag with any namespace prefix: an element's whole text, or a self-closing tag
const element = (tag: string) =>
  new RegExp(
    `<(\\w+:)?${tag}\\b[^>]*/>|<(\\w+:)?${tag}\\b[^>]*>[\\s\\S]*?</(?:\\w+:)?${tag}>`,
    "g",
  );
const startTag = (tag: string) => new RegExp(`<(?:\\w+:)?${tag}\\b[^>]*>`, "g");

const attr = (tag: string, name: string): string | undefined =>
  tag
    .match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`))
    ?.slice(1)
    .find((v) => v !== undefined);

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

// annotations/*.xml, in name order, read as metadata.xml is (UTF-8, or UTF-16 by its BOM)
function readAnnotationFiles(modelDir: string): AnnotationFile[] {
  const dir = path.join(modelDir, FOLDER);
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /\.xml$/i.test(d.name))
    .map((d) => d.name)
    .sort() // listing order depends on the filesystem
    .map((name) => ({ name, xml: readMetadata(path.join(dir, name)) }));
}

// An edmx 4.0 document with <Annotations> in a <Schema>, or a startup error saying what it is
function checkFile({ name, xml }: AnnotationFile): void {
  const where = `${FOLDER}/${name}`;
  const valid = XMLValidator.validate(xml);
  if (valid !== true)
    throw configError(
      `${where} isn't well-formed XML, line ${valid.err.line}: ${valid.err.msg}`,
    );
  const edmx = (parser.parse(xml) as EdmxDocument).Edmx;
  if (!edmx) throw configError(`${where}: no <edmx:Edmx> root element`);
  if (String(edmx.Version) !== "4.0")
    throw configError(
      `${where}: an annotation file is an edmx document of Version="4.0", this one's is ${edmx.Version ?? "missing"}`,
    );
  const schemas = edmx.DataServices?.Schema || [];
  if (!schemas.some((s) => s.Annotations?.length))
    throw configError(
      `${where}: no <Annotations> in an <edmx:DataServices><Schema>`,
    );
}

// The element's text, its lines after the first indented to `indent` (they were indented
// for `column`, where the element starts)
function reindent(text: string, column: number, indent: string): string {
  return text
    .split("\n")
    .map((line, i) =>
      i === 0
        ? line
        : indent + line.replace(new RegExp(`^[ \\t]{0,${column}}`), ""),
    )
    .join("\n");
}

const columnOf = (xml: string, index: number) =>
  index - (xml.lastIndexOf("\n", index - 1) + 1);

// Removes [start, end) from text, and the line it was on if nothing else is
function cut(text: string, start: number, end: number): string {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end);
  const before = text.slice(lineStart, start);
  const after = text.slice(end, lineEnd === -1 ? undefined : lineEnd);
  if (!before.trim() && !after.trim())
    return text.slice(0, lineStart) + text.slice(lineEnd + 1 || text.length);
  return text.slice(0, start) + text.slice(end);
}

// The <Annotation> children of an <Annotations> block, where each starts and ends
function annotationsIn(
  block: string,
): { start: number; end: number; tag: string }[] {
  const out: { start: number; end: number; tag: string }[] = [];
  let depth = 0;
  let open: { start: number; tag: string } | undefined;
  for (const m of block.matchAll(TAG)) {
    const [text, close, name, , selfClosing] = m;
    if (!name) continue;
    const isAnnotation = name.replace(/^\w+:/, "") === "Annotation";
    if (close) {
      depth--;
      if (depth === 1 && open && isAnnotation) {
        out.push({ ...open, end: m.index + text.length });
        open = undefined;
      }
      continue;
    }
    if (depth === 1 && isAnnotation) {
      if (selfClosing) {
        out.push({ start: m.index, end: m.index + text.length, tag: text });
        continue;
      }
      open = { start: m.index, tag: text };
    }
    if (!selfClosing) depth++;
  }
  return out;
}

// Inserts lines in front of the element at index: on lines of their own, indented as the
// element is, when it starts a line
function insertBefore(
  xml: string,
  index: number,
  lines: (indent: string) => string[],
): string {
  const lineStart = xml.lastIndexOf("\n", index - 1) + 1;
  const indent = xml.slice(lineStart, index);
  if (/^[ \t]*$/.test(indent))
    return (
      xml.slice(0, lineStart) +
      lines(indent)
        .map((l) => `${indent}${l}\n`)
        .join("") +
      xml.slice(lineStart)
    );
  return xml.slice(0, index) + lines("").join("") + xml.slice(index);
}

// metadata.xml's text with the files' references and blocks merged in (see the top). Without
// files, the text as it is.
function mergeAnnotations(
  metadataXml: string,
  files: AnnotationFile[],
): { xml: string; files: MergedFile[] } {
  if (!files.length) return { xml: metadataXml, files: [] };
  for (const file of files) checkFile(file);
  const isV2 = !/<(?:\w+:)?Edmx\b[^>]*\sVersion\s*=\s*["']4/.test(metadataXml);

  // The namespaces metadata.xml declares, the aliases it gives them, and the
  // (namespace, alias) pairs it includes
  const schemaNamespaces = new Set<string>();
  const aliases = Object.create(null) as Record<string, string>;
  // Where each alias comes from, for an error naming both
  const aliasFrom = Object.create(null) as Record<string, string>;
  for (const [tag] of metadataXml.matchAll(startTag("Schema"))) {
    const ns = attr(tag, "Namespace");
    if (!ns) continue;
    schemaNamespaces.add(ns);
    const alias = attr(tag, "Alias");
    if (alias) {
      aliases[alias] = ns;
      aliasFrom[alias] = "metadata.xml";
    }
  }
  const included = new Set<string>();
  for (const [ref] of metadataXml.matchAll(element("Reference")))
    for (const [tag] of ref.matchAll(startTag("Include"))) {
      const ns = attr(tag, "Namespace");
      if (!ns) continue;
      const alias = attr(tag, "Alias") || ns;
      included.add(`${ns} ${alias}`);
      aliases[alias] = ns;
      aliasFrom[alias] = "metadata.xml";
    }
  const qualify = (name: string, own: Record<string, string>) => {
    const dot = name.lastIndexOf(".");
    const prefix = name.slice(0, dot);
    return `${own[prefix] || aliases[prefix] || prefix}${name.slice(dot)}`;
  };
  // A target with its aliases resolved: "SAP.Flight/Carrier" -> "ZSFLIGHT_SRV.Flight/Carrier"
  const resolve = (target: string, own: Record<string, string>) =>
    target.replace(
      /(^|[(,/])([\w.]+)\.(?=[^.(),/]+(?:[(),/]|$))/g,
      (all, lead: string, prefix: string) => {
        const ns = own[prefix] || aliases[prefix];
        return ns ? `${lead}${ns}.` : all;
      },
    );
  const keyOf = (
    target: string,
    tag: string,
    own: Record<string, string>,
  ): string | undefined => {
    const term = attr(tag, "Term");
    return term
      ? `${target} ${qualify(term, own)} ${attr(tag, "Qualifier") ?? ""}`
      : undefined;
  };

  // Each file's references and blocks, then which file sets each annotation (the last wins)
  const references: string[] = [];
  const merged: {
    file: MergedFile;
    blocks: { open: string; body: string; target: string; column: number }[];
    own: Record<string, string>;
  }[] = [];
  const setBy = new Map<string, number>();
  files.forEach(({ name, xml }, i) => {
    const where = `${FOLDER}/${name}`;
    // The aliases of the service itself, which targets are rewritten from
    const self = Object.create(null) as Record<string, string>;
    for (const m of xml.matchAll(element("Reference"))) {
      const [ref] = m;
      const prefix = (m[1] || m[2] || "").slice(0, -1);
      let kept = ref;
      let includes = 0;
      for (const [tag] of [...ref.matchAll(element("Include"))].reverse()) {
        const ns = attr(tag, "Namespace");
        if (!ns) continue;
        const alias = attr(tag, "Alias") || ns;
        let drop = false;
        if (schemaNamespaces.has(ns)) {
          self[alias] = ns;
          drop = true;
        } else if (included.has(`${ns} ${alias}`)) drop = true;
        else if (aliases[alias] && aliases[alias] !== ns)
          throw configError(
            `${where}: alias ${alias} stands for ${ns}, but ${aliasFrom[alias]} has it for ${aliases[alias]}: give one of them another alias`,
          );
        if (drop) {
          const at = kept.indexOf(tag);
          kept = cut(kept, at, at + tag.length);
          continue;
        }
        included.add(`${ns} ${alias}`);
        aliases[alias] = ns;
        aliasFrom[alias] = where;
        includes++;
      }
      if (!includes && !/<(?:\w+:)?IncludeAnnotations\b/.test(kept)) continue;
      // V2 metadata's edmx prefix is V2's: UI5 reads only references in V4's
      const declaration = prefix ? `xmlns:${prefix}` : "xmlns";
      const declared = new RegExp(`^<[^>]*\\s${declaration}\\s*=`);
      if ((isV2 || prefix !== "edmx") && !declared.test(kept))
        kept = kept.replace(
          /^<[\w:]+/,
          (open) => `${open} ${declaration}="${EDMX_V4}"`,
        );
      references.push(reindent(kept, columnOf(xml, m.index), ""));
    }

    const file: MergedFile = { name, xml, targets: [], overriding: 0 };
    const blocks = [];
    for (const m of xml.matchAll(element("Annotations"))) {
      const [block] = m;
      // Prefixed blocks would need their prefix declared: written as Gateway does, unprefixed
      if (m[1] || m[2]) continue;
      let open = block.match(/^<Annotations\b[^>]*>/)![0];
      const written = attr(open, "Target");
      if (!written) continue;
      const target = resolve(written, self);
      open = open.replace(
        /\sTarget\s*=\s*("[^"]*"|'[^']*')/,
        ` Target="${esc(target)}"`,
      );
      if (!/\sxmlns\s*=/.test(open))
        open = open.replace(/\/?>$/, ` xmlns="${EDM_V4}"$&`);
      if (!file.targets.includes(target)) file.targets.push(target);
      blocks.push({
        open,
        body: block.slice(block.match(/^<Annotations\b[^>]*>/)![0].length),
        target,
        column: columnOf(xml, m.index),
      });
      for (const a of annotationsIn(block)) {
        const key = keyOf(target, a.tag, self);
        if (key) setBy.set(key, i);
      }
    }
    merged.push({ file, blocks, own: self });
  });

  // metadata.xml's annotations a file sets are dropped: from its blocks (a block left with
  // none goes too), and those written inline on an element. Each edit is where it is in the
  // text, applied from the end, so the positions before it hold.
  const edits: { start: number; end: number; text?: string }[] = [];
  const overriddenBy = (target: string, tag: string) => {
    const by = setBy.get(keyOf(resolve(target, {}), tag, {}) ?? "");
    if (by !== undefined) merged[by].file.overriding++;
    return by !== undefined;
  };
  for (const m of metadataXml.matchAll(element("Annotations"))) {
    const [block] = m;
    const open = block.match(/^<(?:\w+:)?Annotations\b[^>]*>/)?.[0];
    const target = open && attr(open, "Target");
    if (!target) continue;
    const children = annotationsIn(block);
    let kept = block;
    let left = children.length;
    for (const a of [...children].reverse()) {
      if (!overriddenBy(target, a.tag)) continue;
      kept = cut(kept, a.start, a.end);
      left--;
    }
    if (kept !== block)
      edits.push({
        start: m.index,
        end: m.index + block.length,
        text: left ? kept : undefined,
      });
  }
  for (const { target, start, end } of inlineAnnotationsIn(metadataXml)) {
    const tag = metadataXml.slice(start).match(/^<[^>]*>/)![0];
    if (overriddenBy(target, tag)) edits.push({ start, end });
  }
  let xml = metadataXml;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start))
    xml =
      text === undefined
        ? cut(xml, start, end)
        : xml.slice(0, start) + text + xml.slice(end);

  // A file's annotations a later file sets are dropped likewise
  const blocks = merged.flatMap(({ blocks, own }, i) =>
    blocks.flatMap(({ open, body, target, column }) => {
      const block = open + body;
      let kept = block;
      let left = 0;
      for (const a of annotationsIn(block).reverse()) {
        const by = setBy.get(keyOf(target, a.tag, own) ?? "");
        if (by !== undefined && by > i) kept = cut(kept, a.start, a.end);
        else left++;
      }
      return left ? [{ text: kept, column }] : [];
    }),
  );

  // The blocks at the end of the <Schema> with the <EntityContainer>, where Gateway puts its
  // own; the references before <edmx:DataServices>
  const container = xml.search(/<(?:\w+:)?EntityContainer\b/);
  const afterContainer =
    container === -1 ? -1 : xml.slice(container).search(/<\/(?:\w+:)?Schema>/);
  const schemaEnd = afterContainer === -1 ? -1 : container + afterContainer;
  // Without a container metadata.xml fails to parse anyway, with its own message
  if (schemaEnd !== -1)
    xml = insertBefore(xml, schemaEnd, (indent) =>
      blocks.map(({ text, column }) =>
        reindent(text, column, `${indent}  `).replace(/^/, "  "),
      ),
    );
  const dataServices = xml.search(/<(?:\w+:)?DataServices\b/);
  if (dataServices !== -1 && references.length)
    xml = insertBefore(xml, dataServices, (indent) =>
      references.map((r) => reindent(r, 0, indent)),
    );
  return { xml, files: merged.map(({ file }) => file) };
}

// The model folder's metadata.xml with its annotation files merged in: what the server, its
// --explain and odata-prova-mock-data parse
function readModelXml(modelDir: string): { xml: string; files: MergedFile[] } {
  return mergeAnnotations(
    readMetadata(path.join(modelDir, "metadata.xml")),
    readAnnotationFiles(modelDir),
  );
}

// The path SAP's catalog service serves an annotation file at, which a V2 app's manifest.json
// names as a data source: /sap/opu/odata/IWFND/CATALOGSERVICE;v=2/Annotations(TechnicalName=
// 'ZSRV_VAN',Version='0001')/$value. The technical name, from a decoded path; the Version is
// ignored, a model folder holding one of each file.
const CATALOG_PATH =
  /^\/sap\/opu\/odata\/iwfnd\/catalogservice;v=2\/Annotations\(([^)]*)\)\/\$value\/?$/i;

function catalogName(decodedPath: string): string | undefined {
  const keys = decodedPath.match(CATALOG_PATH)?.[1];
  return keys
    ?.match(/(?:^|,)\s*TechnicalName\s*=\s*'((?:[^']|'')*)'/i)?.[1]
    .replace(/''/g, "'");
}

// What the catalog service answers for the technical name: annotations/<name>.xml as written
// (the name's case aside), as SAP serves the file. Without one, the annotations of the V2
// $metadata, which carries them already: the app's request is answered rather than failing.
function catalogAnnotations(
  name: string,
  files: MergedFile[],
  v2Metadata: string,
): { xml: string; file?: string } {
  const file = files.find(
    (f) => f.name.replace(/\.xml$/i, "").toLowerCase() === name.toLowerCase(),
  );
  if (file) return { xml: file.xml, file: file.name };
  // Each element on lines of its own, indented by `by`
  const elements = (tag: string, by: string) =>
    [...v2Metadata.matchAll(element(tag))].map(
      (m) => by + reindent(m[0], columnOf(v2Metadata, m.index), by),
    );
  return {
    xml: [
      '<?xml version="1.0" encoding="utf-8"?>',
      `<edmx:Edmx Version="4.0" xmlns:edmx="${EDMX_V4}">`,
      ...elements("Reference", "  "),
      "  <edmx:DataServices>",
      `    <Schema Namespace="${esc(name)}" xmlns="${EDM_V4}">`,
      ...elements("Annotations", "      "),
      "    </Schema>",
      "  </edmx:DataServices>",
      "</edmx:Edmx>",
      "",
    ].join("\n"),
  };
}

// The startup log's line for each file
function describeFiles(files: MergedFile[]): string[] {
  return files.map(
    ({ name, targets, overriding }) =>
      `annotations: ${name} (${plural(targets.length, "target")}${
        overriding ? `, ${overriding} overriding metadata.xml` : ""
      })`,
  );
}

// A warning for each file with targets the model doesn't have: a VAN written for another
// version of the service. Its blocks stay: clients skip what they can't resolve.
function checkTargets(model: Model, files: MergedFile[]): string[] {
  const containerName = `${model.container.namespace}.${model.container.name}`;
  const operations = [
    ...model.operations.bound,
    ...Object.values(model.operations.imports),
  ];
  const qualify = (name: string) => {
    const dot = name.lastIndexOf(".");
    const prefix = name.slice(0, dot);
    return `${model.aliases[prefix] || prefix}${name.slice(dot)}`;
  };
  const known = (target: string): boolean => {
    const [, written, member] =
      target.match(/^([^/(]+)(?:\([^)]*\))?(?:\/([^/]+))?/) || [];
    if (!written) return false;
    const name = qualify(written);
    const type = model.entityTypes[name] || model.complexTypes[name];
    if (type)
      return (
        !member ||
        member in type.properties ||
        ("navigationProperties" in type &&
          type.navigationProperties.some((n) => n.name === member))
      );
    const enumType = model.enumTypes[name];
    if (enumType)
      return !member || enumType.members.some((m) => m.name === member);
    if (name === containerName)
      return (
        !member ||
        member in model.entitySets ||
        member in model.operations.imports ||
        !!model.singletons?.includes(member)
      );
    return operations.some((op) => op.fullName === name);
  };
  return files.flatMap(({ name, targets }) => {
    const unknown = targets.filter((t) => !known(t));
    if (!unknown.length) return [];
    const shown = unknown.slice(0, 5).join(", ");
    const more = unknown.length > 5 ? ` and ${unknown.length - 5} more` : "";
    return [
      `${FOLDER}/${name}: ${plural(unknown.length, "target")} metadata.xml doesn't have, from another version of the service? ${shown}${more}`,
    ];
  });
}

export {
  catalogName,
  catalogAnnotations,
  readAnnotationFiles,
  readModelXml,
  mergeAnnotations,
  describeFiles,
  checkTargets,
};

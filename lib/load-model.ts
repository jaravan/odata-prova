// What the server (app.ts) and the service without one (core.ts) have in common: reading the
// model folder, and which requests are whose
import {
  checkTargets,
  describeFiles,
  readModelXml,
  type MergedFile,
} from "./annotation-files.ts";
import { configError, loadConfig } from "./config.ts";
import { emitV2 } from "./emit-v2.ts";
import { emitV4 } from "./emit-v4.ts";
import { parseMetadata } from "./metadata.ts";
import { resolveMockRules, type MockRules } from "./mock-rules.ts";
import { disk, type ModelFiles } from "./model-files.ts";
import type { Model } from "./model.ts";
import type { JoinMode } from "./navigations.ts";
import { operationRules } from "./operation-rules.ts";
import type { Protocol, Rules } from "./protocol.ts";
import v2 from "./protocols/v2.ts";
import v4 from "./protocols/v4.ts";
import { Store } from "./store.ts";

const protocols: Record<"v2" | "v4", Protocol> = { v2, v4 };

interface ModelOptions {
  modelDir: string;
  joins: JoinMode;
  mockRows: number;
  fillColumns?: boolean;
  log: (message: string) => void;
  files?: ModelFiles;
}

// Reads the model folder: the model, its rules, and a store with its rows
function loadModel({
  modelDir,
  joins,
  mockRows,
  fillColumns = false,
  log,
  files = disk,
}: ModelOptions): {
  model: Model;
  store: Store;
  rules: Rules;
  mockRules: MockRules;
  metadata: Record<"v2" | "v4", string>;
  annotationFiles: MergedFile[];
} {
  // Read input metadata file, with the annotation files merged in (see annotation-files.ts)
  const { xml, files: annotationFiles } = readModelXml(modelDir, files);

  // Parse metadata file info
  const model = parseMetadata(xml, { joins });
  model.warnings.push(...checkTargets(model, annotationFiles));

  log(
    `Model ${modelDir} (OData V${model.sourceVersion} document): ${Object.keys(model.entitySets).length} entity sets`,
  );
  for (const line of describeFiles(annotationFiles)) log(`  ${line}`);
  for (const warning of model.warnings) log(`  ${warning}`);
  const drafts = Object.values(model.entitySets).filter((es) => es.draft);
  if (drafts.length)
    log(
      `  draft-enabled: ${drafts.map((es) => (es.draft?.root ? `${es.name} (root)` : es.name)).join(", ")}`,
    );
  const config = loadConfig(modelDir, files);
  const rules = operationRules(model, config);
  // Checked at startup, a mistake stopping it with how to fix it
  const mockRules = resolveMockRules(model, config.mock, mockRows);

  // Instantiate storage
  const store = new Store(model, modelDir, log, {
    mockRows,
    mockRules,
    fillColumns,
    files,
  });

  return {
    model,
    store,
    rules,
    mockRules,
    annotationFiles,
    // Whichever flavour the model was written in is served verbatim on that protocol's
    // $metadata; the other one is generated from the model.
    metadata: {
      v2: model.sourceVersion === "2.0" ? xml : emitV2(model),
      v4: model.sourceVersion === "4.0" ? xml : emitV4(model),
    },
  };
}

// The methods X-HTTP-Method can stand for
const TUNNELLED = new Set(["PUT", "PATCH", "MERGE", "DELETE"]);

// The method a request stands for. HEAD is GET without a body: UI5 sends HEAD to the service
// root, e.g. to fetch a CSRF token. A POST with X-HTTP-Method is that method, sent by a client
// that can't send it as it is: UI5's V2 model does so for a MERGE outside a $batch.
function methodOf(method: string, tunnelled?: string): string {
  if (method === "HEAD") return "GET";
  const meant = tunnelled?.trim().toUpperCase();
  return method === "POST" && meant && TUNNELLED.has(meant) ? meant : method;
}

// A path no request can reach, or that takes another's requests, would only show as 404s
function checkServicePaths(
  v2Path: string | undefined,
  v4Path: string | undefined,
): void {
  const paths = [v2Path, v4Path].filter(Boolean) as string[];
  for (const p of paths)
    if (!p.startsWith("/"))
      throw configError(`A service path starts with /, got ${p}`);
  if (paths.length < 2) return;
  const [v2, v4] = paths.map((p) => p.replace(/\/+$/, ""));
  if (v2 === v4)
    throw configError(`V2 and V4 can't have the same path, ${v2Path}`);
  if (v2.startsWith(`${v4}/`) || v4.startsWith(`${v2}/`))
    throw configError(
      `One service path can't be inside the other: ${v2Path} and ${v4Path}`,
    );
}

// A service path as a request may write it: an escape's hex digits come in either case
function pathPattern(servicePath: string): string {
  return escapeRegex(servicePath).replace(/%[0-9A-F]{2}/g, (escape) =>
    [...escape]
      .map((c) => (c.toLowerCase() === c ? c : `[${c}${c.toLowerCase()}]`))
      .join(""),
  );
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export { checkServicePaths, loadModel, methodOf, pathPattern, protocols };

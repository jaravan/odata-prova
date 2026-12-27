// The service without a server: the model, its store and the V2 and V4 services on it, answering
// requests given as plain objects. For a browser, a worker or a test. app.ts puts Express around
// the same parts. Neither this nor what it imports needs a Node module (see model-files.ts).
import { createBatchRunner } from "./batch.ts";
import type { ETagMode } from "./etag.ts";
import { loadHandlers } from "./handlers.ts";
import {
  checkServicePaths,
  loadModel,
  methodOf,
  pathPattern,
  protocols,
} from "./load-model.ts";
import { inMemory, text } from "./model-files.ts";
import type { JoinMode } from "./navigations.ts";
import { HttpError, decodeUrl, serviceUrlPath } from "./query.ts";
import { Queue } from "./queue.ts";
import { ODataService } from "./service.ts";
import { keepLongNumbers } from "./types.ts";
import { responseText } from "./work.ts";

export interface ServiceOptions {
  // The model's files by their path, as text or bytes: { "MySrv/metadata.xml": "..." }
  files: Readonly<Record<string, string | Uint8Array>>;
  // The folder among them with metadata.xml: "MySrv". None: they have no folder
  modelDir?: string;
  // Where each protocol is served; a falsy path disables it
  v2Path?: string;
  v4Path?: string;
  log?: (message: string) => void;
  // As createApp's (see app.ts)
  mockRows?: number;
  etags?: ETagMode;
  joins?: JoinMode;
  pageSize?: number;
  // With mockRows: a property a data file has no column for gets generated values, rather than
  // none. For a metadata.xml that's being worked on.
  fillColumns?: boolean;
}

export interface ServiceRequest {
  method: string;
  // The path and query, without a host
  url: string;
  // Their names in lower case
  headers?: Record<string, string | undefined>;
  body?: string | Uint8Array;
}

export interface ServiceResponse {
  status: number;
  headers: Record<string, string>;
  body?: string | Uint8Array;
}

// What the metadata declares, by name. Written out rather than taken from model.ts, whose types
// are internal: they may change in any release, and what's here can't.
export interface ServiceModel {
  // By qualified name ("Namespace.Name"), what's inherited included
  entityTypes: Readonly<Record<string, ServiceEntityType>>;
  // entityType: its type's qualified name
  entitySets: Readonly<Record<string, { name: string; entityType: string }>>;
  container: { namespace: string; name: string };
  // As the metadata declares them, and as each protocol serves them
  operations: ServiceOperations;
  operationViews: Readonly<Record<"2.0" | "4.0", ServiceOperations>>;
}

export interface ServiceEntityType {
  properties: Readonly<Record<string, { name: string }>>;
  // targetType: the qualified name of the type it leads to
  navigations: Readonly<Record<string, { name: string; targetType: string }>>;
  // SiblingEntity and DraftAdministrativeData of a draft-enabled type
  draftNavigations?: ServiceEntityType["navigations"];
}

// The bound actions and functions
export interface ServiceOperations {
  bound: readonly { fullName: string }[];
}

export interface Service {
  model: ServiceModel;
  // What looks like a mistake in the files: also in the log
  warnings: string[];
  // undefined: the URL is neither service's
  handle: (request: ServiceRequest) => Promise<ServiceResponse | undefined>;
}

// A service on files held in memory. Rejects when they can't be served, saying why.
async function createService({
  files: given,
  modelDir = "",
  v2Path,
  v4Path,
  log = () => {},
  mockRows = 0,
  etags = "lenient",
  joins = "guess",
  pageSize = 0,
  fillColumns = false,
}: ServiceOptions): Promise<Service> {
  checkServicePaths(v2Path, v4Path);
  const files = inMemory(given);
  const { model, store, rules, metadata } = loadModel({
    modelDir,
    joins,
    mockRows,
    fillColumns,
    log,
    files,
  });
  const handlers = await loadHandlers(modelDir, model, log, files);
  const queue = new Queue();
  const services = (["v2", "v4"] as const).flatMap((name) => {
    const at = name === "v2" ? v2Path : v4Path;
    if (!at) return [];
    const service = new ODataService({
      model,
      store,
      protocol: protocols[name],
      servicePath: serviceUrlPath(at.replace(/\/+$/, "")),
      metadataXml: metadata[name],
      log,
      rules,
      etags,
      pageSize,
      queue,
      handlers,
    });
    const path = pathPattern(service.servicePath);
    return {
      service,
      batch: createBatchRunner(service),
      root: new RegExp(`^${path}(/|$)`),
      batchUrl: new RegExp(`^${path}/(?:\\$|%24)batch$`),
    };
  });

  async function handle(
    request: ServiceRequest,
  ): Promise<ServiceResponse | undefined> {
    const { method, url, headers = {} } = request;
    const at = url.indexOf("?");
    const [path, search] =
      at < 0 ? [url, ""] : [url.slice(0, at), url.slice(at + 1)];
    const found = services.find(({ root }) => root.test(path));
    if (!found) return undefined;
    const { protocol } = found.service;
    // UI5 fetches a CSRF token before write requests; a fixed dummy token is enough for a mock
    const token: Record<string, string> =
      headers["x-csrf-token"]?.toLowerCase() === "fetch"
        ? { "X-CSRF-Token": "mock-csrf-token" }
        : {};
    const body =
      request.body instanceof Uint8Array ? text(request.body) : request.body;
    let result;
    try {
      if (method === "POST" && found.batchUrl.test(path)) {
        const answer = await found.batch(
          headers["content-type"] ?? "",
          body ?? "",
        );
        return { ...answer, headers: { ...token, ...answer.headers } };
      }
      result = await found.service.dispatch(
        methodOf(method, headers["x-http-method"]),
        decodeUrl(path),
        queryOf(search),
        body ? parseBody(body) : undefined,
        headers,
      );
    } catch (e) {
      const known = e instanceof HttpError;
      if (!known) console.error(e);
      result = protocol.error(
        known ? e.status : 500,
        (e as Error).message,
        known ? e.code : undefined,
      );
    }
    const answer: ServiceResponse = {
      status: result.status,
      headers: { ...token, ...protocol.headers, ...result.headers },
    };
    if (result.status === 204 || result.body === undefined) return answer;
    answer.headers["Content-Type"] = result.contentType || "application/json";
    if (method !== "HEAD")
      answer.body =
        typeof result.body === "string" || result.body instanceof Uint8Array
          ? result.body
          : responseText(result.body);
    return answer;
  }

  return { model, warnings: [...model.warnings, ...store.warnings], handle };
}

// As Express reads a query: an option given twice is a list
function queryOf(search: string): Record<string, string | string[]> {
  const params = new URLSearchParams(search);
  return Object.fromEntries(
    [...new Set(params.keys())].map((name) => {
      const all = params.getAll(name);
      return [name, all.length > 1 ? all : all[0]];
    }),
  );
}

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body, keepLongNumbers);
  } catch (e) {
    const deep = /call stack/i.test((e as Error).message);
    throw new HttpError(
      400,
      deep ? "The request is nested too deeply" : (e as Error).message,
    );
  }
}

export { createService };
export type { ETagMode, JoinMode };

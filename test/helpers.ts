import path from "node:path";
import type { Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { createApp, type AppOptions } from "../lib/app.ts";

// A response as the tests read it: the body is parsed JSON, or text
type Reply = { status: number; headers: Headers; body: any };

// A frozen copy of examples/PurchaseOrderSrv, so the example data can change without
// breaking assertions on it
const PO_MODEL = path.join(import.meta.dirname, "fixtures", "PurchaseOrderSrv");
const SALES_MODEL = path.join(import.meta.dirname, "fixtures", "SalesSrv");

// The Nullable="false" values of PO_MODEL's order and item other than their keys, for a
// write to start from
const ORDER = {
  Supplier: "Supplier",
  CompanyCode: "1000",
  OrderDate: "2025-01-01",
  Status: "Open",
  Currency: "EUR",
  TotalAmount: "1.00",
};
const ITEM = {
  Material: "M",
  Description: "d",
  Quantity: "1.000",
  Unit: "EA",
  NetPrice: "1.00",
  Currency: "EUR",
};

// Starts the app on an ephemeral port with both protocols mounted under /odata/v2/T and
// /odata/v4/T, and returns small fetch wrappers that parse the response for you. options go
// to createApp (mockRows, etags).
async function start(modelDir = PO_MODEL, options: Partial<AppOptions> = {}) {
  const built = createApp({
    modelDir,
    v2Path: "/odata/v2/T",
    v4Path: "/odata/v4/T",
    log: () => {},
    ...options,
  });
  // Every transaction checks that its log undoes all it changed (see Store.audit)
  built.store.audit = true;
  // On the address the tests call, not every address: another program's listener on
  // 127.0.0.1 can share a port with one on every address, and would get the requests
  // Express 5 hands a listen error to the callback rather than throwing it
  const server = await new Promise<Server>((resolve, reject) => {
    const s = built.app.listen(0, "127.0.0.1", (err) =>
      err ? reject(err) : resolve(s),
    );
  });
  // Closed with a reset, not the usual close: a closed connection's port waits about a
  // minute (TIME_WAIT) before it's free again, and the suite closes hundreds. Where there are
  // few ephemeral ports (WSL with mirrored networking: 301), new servers found none.
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    ...built,
    base,
    v2: `${base}/odata/v2/T`,
    v4: `${base}/odata/v4/T`,
    // The server, then the app (its persistence, if any)
    close: async () => {
      // Before close(), which would end the idle ones the usual way
      for (const socket of sockets) socket.resetAndDestroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // The port is free at once, and the next server may get it: the client's pooled
      // connections to this one must see the reset first, or a request to the next server
      // goes out on one of them and fails (ECONNRESET)
      await new Promise((resolve) => setTimeout(resolve, 10));
      await built.close();
    },
  };
}

// Text as a RegExp reads it literally: a Windows path's backslashes would be escapes
const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function parse(res: Response): Promise<any> {
  const text = await res.text();
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") && text ? JSON.parse(text) : text;
}

async function get(
  url: string,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const res = await fetch(url, { headers });
  return { status: res.status, headers: res.headers, body: await parse(res) };
}

async function send(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await parse(res) };
}

// Builds a multipart $batch body. parts: array of either a request { method, url, body,
// headers } or a changeset (array of requests).
type BatchRequest = {
  method: string;
  url: string;
  body?: unknown;
  headers?: Record<string, string>;
  contentId?: string;
};
type BatchPart = BatchRequest | BatchRequest[];

function batchBody(parts: BatchPart[], boundary = "batch_test") {
  const http = (r: BatchRequest) => {
    const headers = Object.entries(r.headers || {})
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    const body = r.body === undefined ? "" : JSON.stringify(r.body);
    return `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n${
      r.contentId ? `Content-ID: ${r.contentId}\r\n` : ""
    }\r\n${r.method} ${r.url} HTTP/1.1\r\n${headers}${
      body ? "Content-Type: application/json\r\n" : ""
    }\r\n${body}\r\n`;
  };
  let out = "";
  parts.forEach((part, i) => {
    if (Array.isArray(part)) {
      const cs = `changeset_${i}`;
      out += `--${boundary}\r\nContent-Type: multipart/mixed; boundary=${cs}\r\n\r\n`;
      for (const r of part) out += `--${cs}\r\n${http(r)}`;
      out += `--${cs}--\r\n`;
    } else {
      out += `--${boundary}\r\n${http(part)}`;
    }
  });
  return {
    body: out + `--${boundary}--\r\n`,
    contentType: `multipart/mixed; boundary=${boundary}`,
  };
}

async function batch(serviceRoot: string, parts: BatchPart[]) {
  const { body, contentType } = batchBody(parts);
  const res = await fetch(`${serviceRoot}/$batch`, {
    method: "POST",
    headers: { "content-type": contentType },
    body,
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

// Pulls the "HTTP/1.1 <status>" lines and JSON bodies out of a multipart batch response.
function batchResponses(text: string) {
  const out: { status: number; headers: Record<string, string>; body: any }[] =
    [];
  const re =
    /HTTP\/1\.1 (\d{3})[^\r\n]*\r\n([\s\S]*?)\r\n\r\n([\s\S]*?)(?=\r\n--|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const headers = Object.fromEntries(
      m[2]
        .split(/\r\n/)
        .filter(Boolean)
        .map((l) => l.split(/:\s*/, 2))
        .map(([k, v]) => [k.toLowerCase(), v]),
    );
    let body: any = m[3];
    try {
      body = JSON.parse(body);
    } catch {
      /* text or empty */
    }
    out.push({ status: Number(m[1]), headers, body });
  }
  return out;
}

// What start() resolves to, for a test's `let s: TestServer`
type TestServer = Awaited<ReturnType<typeof start>>;

export type { Reply, BatchPart, TestServer };
export {
  PO_MODEL,
  SALES_MODEL,
  ORDER,
  ITEM,
  literally,
  start,
  get,
  send,
  batch,
  batchResponses,
};

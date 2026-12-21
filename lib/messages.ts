// SAP messages: what a handler tells the user besides its answer, as Fiori shows them (its
// message popover, or on a field with target). A successful answer carries them in a header:
//
//   V2  sap-message:  { "code": "", "message": "Approved", "severity": "success",
//                       "target": "", "transition": true, "details": [ ...the others ] }
//   V4  sap-messages: [ { "code": "", "message": "Approved", "numericSeverity": 1 } ]
//
// An error message (msg.error) makes the request fail instead: 400, the first error as the
// error answer's text, the other messages in its details (see errorFrom). A failing request's
// messages go there too, whatever failed it:
//
//   V2  { "error": { "code", "message": { "lang", "value" }, "target",
//                    "innererror": { "errordetails": [ { "code", "message", "severity", ... } ] } } }
//   V4  { "error": { "code", "message", "target",
//                    "details": [ { "code", "message", "@Common.numericSeverity": 3 } ] } }
//
// The forms UI5 reads (its ODataMessageParser on V2, the "Server Messages in the OData V4
// Model" guide on V4). target is sent as the handler writes it: relative to the requested
// resource, as the client expects it.

import { configError } from "./config.ts";
import { HttpError } from "./query.ts";
import type { ODataResponse, ODataVersion } from "./model.ts";

type Severity = "success" | "info" | "warning" | "error";
interface Message {
  severity: Severity;
  message: string;
  code: string;
  target?: string;
}
interface MessageOptions {
  target?: string;
  code?: string;
}
// What a handler gets as msg: msg.success("Approved", { target, code })
type Messages = Record<
  Severity,
  (message: string, options?: MessageOptions) => void
>;

// V4's numbers for a severity (Common.numericSeverity)
const NUMERIC: Record<Severity, number> = {
  success: 1,
  info: 2,
  warning: 3,
  error: 4,
};

const SEVERITIES = Object.keys(NUMERIC) as Severity[];

// A config.json rule's messages: { "success": "Order approved", "warning": "..." }, in the
// order written. Checked at startup: a mistake stops it, saying what's wrong (where: the
// file and the rule).
function ruleMessages(written: unknown, where: string): Message[] {
  if (!written || typeof written !== "object" || Array.isArray(written))
    throw configError(
      `${where}: an object of texts by severity, { "success": "Approved" }`,
    );
  return Object.entries(written).map(([severity, message]) => {
    if (!SEVERITIES.includes(severity as Severity))
      throw configError(
        `${where}.${severity}: a severity is ${SEVERITIES.join(", ")}`,
      );
    if (typeof message !== "string" || !message)
      throw configError(
        `${where}.${severity}: the text is a string, not empty`,
      );
    return { severity: severity as Severity, message, code: "" };
  });
}

// A request's messages, and the msg that adds to them, after those it starts with (a
// rule's). A wrong call is the handler's mistake: it throws, and the request answers 500
// with what's wrong.
function messageCollector(first: readonly Message[] = []): {
  msg: Messages;
  list: Message[];
} {
  const list: Message[] = [...first];
  const add =
    (severity: Severity) =>
    (message: string, options: MessageOptions = {}): void => {
      if (typeof message !== "string" || !message)
        throw new Error(
          `msg.${severity}(...): the text is a string, not empty`,
        );
      for (const name of ["target", "code"] as const)
        if (options[name] !== undefined && typeof options[name] !== "string")
          throw new Error(`msg.${severity}(...): ${name} is a string`);
      list.push({
        severity,
        message,
        code: options.code ?? "",
        ...(options.target !== undefined && { target: options.target }),
      });
    };
  return {
    msg: {
      success: add("success"),
      info: add("info"),
      warning: add("warning"),
      error: add("error"),
    },
    list,
  };
}

// JSON for a header: a header's value is ASCII, so other characters are \u escapes, which
// JSON.parse reads back
function headerJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// V2's form of messages, in the sap-message header and an error's errordetails.
// transition: about this request, not the entity's state, so UI5 keeps it until the app
// removes it.
function v2Messages(list: readonly Message[]) {
  return list.map((m) => ({
    code: m.code,
    message: m.message,
    severity: m.severity,
    target: m.target ?? "",
    transition: true,
  }));
}

// V4's form of an error's details: the severity as an annotation
function v4Details(list: readonly Message[]) {
  return list.map((m) => ({
    code: m.code,
    message: m.message,
    ...(m.target !== undefined && { target: m.target }),
    "@Common.numericSeverity": NUMERIC[m.severity],
  }));
}

// The error a request's messages make it fail with: 400 for its first error message, with
// the others as details. None without an error message.
function errorFrom(list: readonly Message[]): HttpError | undefined {
  const first = list.find((m) => m.severity === "error");
  if (!first) return undefined;
  return new HttpError(400, first.message, first.code || undefined, {
    target: first.target,
    details: list.filter((m) => m !== first),
  });
}

// The response, with the messages in the protocol's header. None: the response as it was.
function withMessages(
  response: ODataResponse,
  version: ODataVersion,
  list: readonly Message[],
): ODataResponse {
  if (!list.length) return response;
  let header: Record<string, string>;
  if (version === "4.0")
    header = {
      "sap-messages": headerJson(
        list.map((m) => ({
          code: m.code,
          message: m.message,
          numericSeverity: NUMERIC[m.severity],
          ...(m.target !== undefined && { target: m.target }),
        })),
      ),
    };
  else {
    // The first message, with the others as its details
    const [first, ...rest] = v2Messages(list);
    header = { "sap-message": headerJson({ ...first, details: rest }) };
  }
  return { ...response, headers: { ...response.headers, ...header } };
}

export {
  errorFrom,
  messageCollector,
  ruleMessages,
  v2Messages,
  v4Details,
  withMessages,
};
export type { Message, MessageOptions, Messages };

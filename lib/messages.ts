// SAP messages: what a handler tells the user besides its answer, as Fiori shows them (its
// message popover, or on a field with target). A successful answer carries them in a header:
//
//   V2  sap-message:  { "code": "", "message": "Approved", "severity": "success",
//                       "target": "", "transition": true, "details": [ ...the others ] }
//   V4  sap-messages: [ { "code": "", "message": "Approved", "numericSeverity": 1 } ]
//
// The forms UI5 reads (its ODataMessageParser on V2, the "Server Messages in the OData V4
// Model" guide on V4). target is sent as the handler writes it: relative to the requested
// resource, as the client expects it.

import type { ODataResponse, ODataVersion } from "./model.ts";

type Severity = "success" | "info" | "warning";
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
const NUMERIC: Record<Severity, number> = { success: 1, info: 2, warning: 3 };

// A request's messages, and the msg that adds to them. A wrong call is the handler's
// mistake: it throws, and the request answers 500 with what's wrong.
function messageCollector(): { msg: Messages; list: Message[] } {
  const list: Message[] = [];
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
    // The first message, with the others as its details. transition: about this request,
    // not the entity's state, so UI5 keeps it until the app removes it.
    const v2 = (m: Message) => ({
      code: m.code,
      message: m.message,
      severity: m.severity,
      target: m.target ?? "",
      transition: true,
    });
    const [first, ...rest] = list;
    header = {
      "sap-message": headerJson({ ...v2(first), details: rest.map(v2) }),
    };
  }
  return { ...response, headers: { ...response.headers, ...header } };
}

export { messageCollector, withMessages };
export type { Message, MessageOptions, Messages };

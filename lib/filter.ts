// $filter, and $compute's expressions: parsed (filter-syntax.ts), checked against the model
// (filter-check.ts), and turned into (row, resolve) => boolean or a value (filter-eval.ts).
// V2 and V4 share this whole pipeline - the only real difference is how literals are
// spelled on the wire (V2 wants datetime'...', guid'...', 12L; V4 just writes
// 2025-01-20 or a bare GUID), so that's the one bit each protocol module has to supply.

import type { Row } from "./model.ts";
import {
  Parser,
  tokenize,
  type LiteralSyntax,
  type PathScope,
  type Resolve,
  type Scope,
  type Value,
} from "./filter-syntax.ts";
import { bounded, evaluate, truthy } from "./filter-eval.ts";
import { checkCondition, checkPaths, expressionType } from "./filter-check.ts";

// Caller (the protocol module) needs to give us parseLiteral(text) and a
// typedLiteralPrefixes set; matchBareLiteral(text) -> { value, type, length } | undefined
// is optional, only V4 needs it since V2 always types its literals explicitly.
function compileFilter(
  text: string,
  protocol: LiteralSyntax,
  scope?: Scope,
  paths?: PathScope,
): (row: Row, resolve: Resolve) => boolean {
  const ast = bounded(() =>
    new Parser(tokenize(text, protocol, scope)).parse(),
  );
  if (paths)
    bounded(() => {
      checkPaths(ast, paths, new Map());
      checkCondition(ast, paths, new Map());
    });
  return (row, resolve) => bounded(() => truthy(evaluate(ast, row, resolve)));
}

// An expression as $compute uses it: its value for a row, and its type
function compileExpression(
  text: string,
  protocol: LiteralSyntax,
  scope?: Scope,
): {
  evaluate(row: Row, resolve: Resolve): Value;
  type(typeOf: (path: string) => string): string | null;
} {
  const ast = bounded(() =>
    new Parser(tokenize(text, protocol, scope)).parse(),
  );
  return {
    evaluate: (row, resolve) => bounded(() => evaluate(ast, row, resolve)),
    type: (typeOf) => bounded(() => expressionType(ast, typeOf)),
  };
}

export { compileExpression, compileFilter };

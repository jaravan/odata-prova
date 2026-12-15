// $filter's syntax: the tokenizer and the recursive-descent parser that turns an expression
// into an AST (Node), and the paths and values it works on. How literals are spelled is the
// protocol's (see LiteralSyntax).
//
// Precedence goes or < and < not < comparison (eq/ne/gt/ge/lt/le/in) < add/sub < mul/div/mod
// < unary minus < primary (literal, property path, function call, parens) - standard hierarchy.

import type {
  ComplexType,
  EntityType,
  EnumType,
  Literal,
  Model,
  Property,
  PropertyValue,
  Row,
} from "./model.ts";
import { HttpError, own } from "./query.ts";
import { isObject } from "./types.ts";
import { enumNamed, enumValue } from "./types-enums.ts";
import {
  FUNCTION_TYPES,
  ROUNDING,
  UNSUPPORTED_FUNCTIONS,
  checkArguments,
} from "./filter-check.ts";

// What a protocol module supplies: how its literals are spelled
export interface LiteralSyntax {
  version?: string;
  typedLiteralPrefixes: Set<string>;
  parseLiteral(text: string): Literal;
  // V4 only: GUIDs, dates and times written without a prefix
  matchBareLiteral?(text: string): (Literal & { length: number }) | undefined;
}

// A value while evaluating: a property's or a literal's, with its Edm type
type Value = Literal;

// What the paths of an expression are checked against: a type's (see pathScope in
// apply-query.ts). collection gives the scope of a collection's items, undefined when they're
// a collection property's.
// The "types" of the paths that have no value to work on (see PathScope): a single-valued
// navigation, and a complex value
const NAVIGATION = "navigation";

const COMPLEX = "complex";

export interface PathScope {
  // The path's type, or an error when there's no such path
  check(path: string): string;
  // What the rows or items of a collection hold, for a lambda: undefined for an item that has
  // no paths of its own
  collection(path: string): PathScope | undefined;
  // The type of one of a collection's items
  itemType(path: string): string;
}

// The field a path ends at in a complex value, and what holds it in item
function fieldAt(type: ComplexType | undefined, path: string, item?: unknown) {
  const parts = path.split("/");
  let at = type,
    holder = item;
  for (const part of parts.slice(0, -1)) {
    const prop = own(at?.properties, part);
    at = prop?.isCollection ? undefined : prop?.complexType;
    holder = isObject(holder) ? holder[part] : null;
  }
  return { field: own(at?.properties, parts[parts.length - 1]), holder };
}

// Reads a property path off a row (the caller knows the entity type and how to follow a
// navigation); .collection reads a path that ends in a collection, for the lambda operators;
// .aggregate gives $these/aggregate(<expression>), the aggregate over the rows being
// filtered, which only a groupby's filter in $apply has (see aggregation.ts)
export interface Resolve {
  (row: Row, path: string): Value;
  collection(row: Row, path: string): Collection;
  aggregate?: (expression: string) => Value;
}

// The related rows of a collection navigation, or the items of a collection-valued property
export type Collection =
  | { rows: Row[]; resolve: Resolve }
  | { values: PropertyValue[]; prop?: Property };

type Token =
  | { kind: "(" | ")" | "," | ":" }
  | ({ kind: "literal" } & Literal)
  | { kind: "op"; value: string }
  | { kind: "func"; value: string }
  | { kind: "path"; value: string }
  | { kind: "lambda"; path: string; value: string }
  // $these/aggregate(Amount with sum): the expression between the parentheses
  | { kind: "these"; value: string };

type Node =
  | {
      literal: unknown;
      type: string | null;
      enumType?: string;
      enumOf?: EnumType;
    }
  | { path: string }
  | { op: string; left: Node; right: Node }
  | { in: true; left: Node; list: Node[] }
  | { not: true; expr: Node }
  | { neg: true; expr: Node }
  | { func: string; args: Node[] }
  | { lambda: string; path: string; variable?: string; predicate?: Node }
  | { these: string };

const KEYWORDS = new Set([
  "eq",
  "ne",
  "gt",
  "ge",
  "lt",
  "le",
  "in",
  "has",
  "and",
  "or",
  "not",
  "add",
  "sub",
  "mul",
  "div",
  "divby",
  "mod",
]);

// What a word is, where a value can be, whatever a property is called. These four are always
// the keyword, as the spec writes them.
const RESERVED = new Set(["true", "false", "null", "not"]);

// What an expression needs of the model. isProperty: whether the type being filtered has a
// property of that name, so that Div eq 5 and True eq true read the property. Where an
// operator can be it's the operator, so that Add add 1 reads each as it should. enumMember:
// the member an enum's literal names, a mistake in which is a 400 rather than no rows.
interface Scope {
  isProperty(name: string): boolean;
  enumMember(literal: Literal): string;
  // Its type, as a literal written with an alias names it too
  enumOf(literal: Literal): EnumType | undefined;
}

function scopeOf(model: Model, type: EntityType): Scope {
  return {
    isProperty: (name) => Object.hasOwn(type.properties, name),
    enumMember({ enumType, value }) {
      const named = enumNamed(model, enumType!);
      if (!named) throw new Error(`${enumType} is not an enum type`);
      return enumValue(value, named);
    },
    enumOf: ({ enumType }) => enumNamed(model, enumType!),
  };
}

function tokenize(
  input: string,
  protocol: LiteralSyntax,
  scope?: Scope,
): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    // ":" separates a lambda variable from its predicate: Items/any(i:i/Material eq 'X')
    if (c === "(" || c === ")" || c === "," || c === ":") {
      tokens.push({ kind: c });
      i++;
      continue;
    }
    if (c === "'") {
      // Quotes escape by doubling up, e.g. 'it''s' means it's - no backslashes in OData strings.
      let j = i + 1;
      let out = "";
      for (;;) {
        if (j >= input.length)
          throw new Error("Unterminated string literal in $filter");
        if (input[j] === "'") {
          if (input[j + 1] === "'") {
            out += "'";
            j += 2;
            continue;
          }
          break;
        }
        out += input[j++];
      }
      tokens.push({ kind: "literal", value: out, type: "Edm.String" });
      i = j + 1;
      continue;
    }
    // Check bare V4 literals (GUIDs, dates/times) before the word and number cases below -
    // they can start with a letter or a digit, so they'd get misread as one of those otherwise.
    const bare = protocol.matchBareLiteral
      ? protocol.matchBareLiteral(input.slice(i))
      : undefined;
    if (bare) {
      tokens.push({ kind: "literal", value: bare.value, type: bare.type });
      i += bare.length;
      continue;
    }
    // From here on it's a bare word - could be a typed literal (datetime'...', guid'...'),
    // a keyword, true/false/null, a function name, a lambda (Items/any), or a property path
    // ($it/Prop: the outer entity).
    const word = input
      .slice(i)
      .match(/^\$?[\p{L}_][\p{L}\p{M}\p{N}_./]*(?:(?<=\/)\$count\b)?/u);
    if (word) {
      const w = word[0];
      // An aggregate expression isn't a filter expression ("Amount with sum"), so its text
      // is kept as it is, up to the closing parenthesis
      if (w === "$these/aggregate" && input[i + w.length] === "(") {
        const start = i + w.length + 1;
        let end = start;
        for (let depth = 1; ; end++) {
          if (end >= input.length)
            throw new Error("Unterminated $these/aggregate( in $filter");
          if (input[end] === "(") depth++;
          else if (input[end] === ")" && --depth === 0) break;
        }
        tokens.push({ kind: "these", value: input.slice(start, end).trim() });
        i = end + 1;
        continue;
      }
      const lambda = w.match(/^(.+)\/(any|all)$/);
      if (lambda && input[i + w.length] === "(") {
        tokens.push({ kind: "lambda", path: lambda[1], value: lambda[2] });
        i += w.length;
        continue;
      }
      if (
        input[i + w.length] === "'" &&
        protocol.typedLiteralPrefixes.has(w.toLowerCase())
      ) {
        const end = input.indexOf("'", i + w.length + 1);
        if (end === -1)
          throw new Error("Unterminated typed literal in $filter");
        const text = input.slice(i, end + 1);
        tokens.push({ kind: "literal", ...protocol.parseLiteral(text) });
        i = end + 1;
        continue;
      }
      // An enum's literal, by its type's qualified name: Sales.Color'Red'
      if (w.includes(".") && input[i + w.length] === "'") {
        let end = input.indexOf("'", i + w.length + 1);
        while (end !== -1 && input[end + 1] === "'")
          end = input.indexOf("'", end + 2);
        if (end === -1)
          throw new Error("Unterminated typed literal in $filter");
        const literal = protocol.parseLiteral(input.slice(i, end + 1));
        tokens.push({
          kind: "literal",
          ...literal,
          value: scope ? scope.enumMember(literal) : literal.value,
          enumType: scope?.enumOf(literal)?.fullName ?? literal.enumType,
          enumOf: scope?.enumOf(literal),
        });
        i = end + 1;
        continue;
      }
      const lower = w.toLowerCase();
      const previous = tokens.at(-1)?.kind;
      const operandHere =
        previous !== "literal" &&
        previous !== "path" &&
        previous !== ")" &&
        previous !== "these";
      if (
        operandHere &&
        !RESERVED.has(w) &&
        input[i + w.length] !== "(" &&
        scope?.isProperty(w)
      )
        tokens.push({ kind: "path", value: w });
      else if (KEYWORDS.has(lower)) tokens.push({ kind: "op", value: lower });
      else if (lower === "true" || lower === "false")
        tokens.push({
          kind: "literal",
          value: lower === "true",
          type: "Edm.Boolean",
        });
      else if (lower === "null")
        tokens.push({ kind: "literal", value: null, type: null });
      else if (input[i + w.length] === "(")
        tokens.push({ kind: "func", value: lower });
      else tokens.push({ kind: "path", value: w });
      i += w.length;
      continue;
    }
    const num = input
      .slice(i)
      .match(/^-?\d+(\.\d+)?([eE][+-]?\d+)?[lLmMdDfF]?/);
    if (num) {
      tokens.push({ kind: "literal", ...protocol.parseLiteral(num[0]) });
      i += num[0].length;
      continue;
    }
    // A minus that doesn't start a number negates what follows: -Price, -(a add b). OData
    // subtracts with sub, so a minus is never binary.
    if (c === "-") {
      tokens.push({ kind: "op", value: "-" });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${c}' in $filter at position ${i}`);
  }
  return tokens;
}

// The parser hands back one of: {literal, type}, {path}, {op, left, right}, {in, left, list},
// {not, expr}, {neg, expr}, {func, args}, {lambda, path, variable, predicate}
// (variable and predicate absent for Items/any()), or {these} ($these/aggregate(...)).
// Nothing fancy, just plain objects.
class Parser {
  tokens: Token[];
  pos: number;
  constructor(tokens: Token[]) {
    this.tokens = tokens;
    this.pos = 0;
  }
  peek(): Token | undefined {
    return this.tokens[this.pos];
  }
  next(): Token | undefined {
    return this.tokens[this.pos++];
  }
  isOp(...values: string[]): boolean {
    const t = this.peek();
    return t !== undefined && t.kind === "op" && values.includes(t.value);
  }
  expect<K extends Token["kind"]>(kind: K): Extract<Token, { kind: K }> {
    const t = this.next();
    if (!t || t.kind !== kind) throw new Error(`Expected ${kind} in $filter`);
    return t as Extract<Token, { kind: K }>;
  }

  parse(): Node {
    const expr = this.parseOr();
    if (this.pos < this.tokens.length)
      throw new Error("Unexpected trailing input in $filter");
    return expr;
  }
  parseOr(): Node {
    let left = this.parseAnd();
    while (this.isOp("or")) {
      this.next();
      left = { op: "or", left, right: this.parseAnd() };
    }
    return left;
  }
  parseAnd(): Node {
    let left = this.parseNot();
    while (this.isOp("and")) {
      this.next();
      left = { op: "and", left, right: this.parseNot() };
    }
    return left;
  }
  parseNot(): Node {
    if (this.isOp("not")) {
      this.next();
      return { not: true, expr: this.parseNot() };
    }
    return this.parseComparison();
  }
  parseComparison(): Node {
    let left: Node = this.parseAdditive();
    for (;;) {
      if (this.isOp("in")) {
        this.next();
        this.expect("(");
        const list: Node[] = [];
        if (this.peek() && this.peek()?.kind !== ")") {
          list.push(this.parseAdditive());
          while (this.peek() && this.peek()?.kind === ",") {
            this.next();
            list.push(this.parseAdditive());
          }
        }
        this.expect(")");
        left = { in: true, left, list };
      } else if (this.isOp("eq", "ne", "gt", "ge", "lt", "le", "has")) {
        const op = this.expect("op").value;
        left = { op, left, right: this.parseAdditive() };
      } else {
        return left;
      }
    }
  }
  parseAdditive(): Node {
    let left = this.parseMultiplicative();
    while (this.isOp("add", "sub")) {
      const op = this.expect("op").value;
      left = { op, left, right: this.parseMultiplicative() };
    }
    return left;
  }
  parseMultiplicative(): Node {
    let left = this.parseUnary();
    while (this.isOp("mul", "div", "divby", "mod")) {
      const op = this.expect("op").value;
      left = { op, left, right: this.parseUnary() };
    }
    return left;
  }
  parseUnary(): Node {
    const t = this.peek();
    // -Price, as the spec writes it; sub Price as well, as it always worked
    if (t && t.kind === "op" && (t.value === "-" || t.value === "sub")) {
      this.next();
      return { neg: true, expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }
  parsePrimary(): Node {
    const t = this.next();
    if (!t) throw new Error("Unexpected end of $filter");
    if (t.kind === "(") {
      const e = this.parseOr();
      this.expect(")");
      return e;
    }
    if (t.kind === "literal")
      return {
        literal: t.value,
        type: t.type,
        enumType: t.enumType,
        enumOf: t.enumOf,
      };
    if (t.kind === "path") return { path: t.value };
    if (t.kind === "these") return { these: t.value };
    if (t.kind === "lambda") {
      this.expect("(");
      if (this.peek()?.kind === ")") {
        this.next();
        if (t.value === "all")
          throw new Error("all() needs a predicate in $filter");
        return { lambda: t.value, path: t.path };
      }
      const variable = this.expect("path").value;
      if (variable.includes("/"))
        throw new Error(`Invalid lambda variable ${variable} in $filter`);
      this.expect(":");
      const predicate = this.parseOr();
      this.expect(")");
      return { lambda: t.value, path: t.path, variable, predicate };
    }
    if (t.kind === "func") {
      // Before its arguments, which for cast and isof name a type, not a property: a
      // function of the spec's the server doesn't have is a 501, any other name a 400
      if (!own(FUNCTION_TYPES, t.value) && !ROUNDING.includes(t.value)) {
        if (UNSUPPORTED_FUNCTIONS.includes(t.value))
          throw new HttpError(
            501,
            `The $filter function ${t.value} is not supported`,
          );
        throw new Error(`Unsupported $filter function ${t.value}`);
      }
      this.expect("(");
      const args: Node[] = [];
      if (this.peek() && this.peek()?.kind !== ")") {
        args.push(this.parseOr());
        while (this.peek() && this.peek()?.kind === ",") {
          this.next();
          args.push(this.parseOr());
        }
      }
      this.expect(")");
      checkArguments(t.value, args.length);
      return { func: t.value, args };
    }
    throw new Error(
      `Unexpected token in $filter: ${t.kind} ${"value" in t ? t.value : ""}`,
    );
  }
}

export { COMPLEX, NAVIGATION, Parser, fieldAt, scopeOf, tokenize };
export type { Node, Scope, Value };

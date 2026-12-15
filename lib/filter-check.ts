// Checking a parsed $filter before it runs: its paths exist, its operands and function
// arguments have types that fit, and what each expression's type is.

import { own } from "./query.ts";
import { isNumericType, isNumberText } from "./types.ts";
import {
  COMPLEX,
  NAVIGATION,
  type Node,
  type PathScope,
} from "./filter-syntax.ts";
import { COMPARISONS, arithmeticType } from "./filter-eval.ts";

// The lambdas a path is inside: what each one's variable stands for
type Variables = Map<string, { scope?: PathScope; item: string }>;

// Where a path starts, as evaluateLambda reads it: its first part may be a lambda's variable
// or $it. No scope for an item of a collection property that has no paths to check here.
function pathStart(path: string, root: PathScope, variables: Variables) {
  const [head, ...parts] = path.split("/");
  const rest = parts.join("/");
  const variable = variables.get(head);
  if (variable) return { scope: variable.scope, rest, item: variable.item };
  return head === "$it" ? { scope: root, rest } : { scope: root, rest: path };
}

function pathType(path: string, root: PathScope, variables: Variables): string {
  const { scope, rest, item } = pathStart(path, root, variables);
  if (!rest) return item ?? "";
  return scope ? scope.check(rest) : "";
}

// Its type, when that can be told: the check of the node, or evaluating it, says what's wrong
function nodeType(
  node: Node,
  root: PathScope,
  variables: Variables,
): string | null {
  try {
    return expressionType(node, (path) => pathType(path, root, variables));
  } catch {
    return null;
  }
}

// A $filter has to come to true or false, and so does what's under and, or, not or a lambda.
// Null does too, as nothing matches it. A property that isn't a boolean would match nothing,
// and say nothing about why.
function checkCondition(
  node: Node,
  root: PathScope,
  variables: Variables,
): void {
  const type = nodeType(node, root, variables);
  if (type && type !== "Edm.Boolean")
    throw new Error(`$filter needs a condition, and this is a ${type}`);
}

const isList = (type: string | null) => !!type?.startsWith("Collection(");

const isEnum = (type: string | null) =>
  !!type &&
  !type.startsWith("Edm.") &&
  !isList(type) &&
  ![NAVIGATION, COMPLEX].includes(type);

// Throws on a path no row could have: from the text alone, as evaluating gets to a path only
// when a row does, and when and and or haven't settled without it.
function checkPaths(node: Node, root: PathScope, variables: Variables): void {
  const check = (child: Node) => checkPaths(child, root, variables);
  const condition = (child: Node) => checkCondition(child, root, variables);
  const typeOfNode = (of: Node) => nodeType(of, root, variables);
  // Text compared with a number has to read as one, whatever rows there are: '1.5' does, and
  // a typo would otherwise be an empty answer
  const checkText = (text: Node, other: Node) => {
    if (!("literal" in text) || typeof text.literal !== "string") return;
    const type = "literal" in other ? other.enumType : typeOfNode(other);
    // An enum's literal is a value of that enum and no other type's
    if (text.enumType) {
      if (type && type !== text.enumType)
        throw new Error(`${text.enumType}'s value isn't a ${type}`);
      return;
    }
    if (!type || text.type !== "Edm.String" || isNumberText(text.literal))
      return;
    if (isNumericType(type))
      throw new Error(`'${text.literal}' is not a value of ${type}`);
  };
  const checkEnums = (a: Node, b: Node) => {
    if ("literal" in a || "literal" in b) return;
    const [x, y] = [typeOfNode(a), typeOfNode(b)];
    if (isEnum(x) && isEnum(y) && x !== y)
      throw new Error(`A ${x} can't be compared with a ${y}`);
  };
  // Such a path is there or null, and that's all that can be asked of it
  const isPath = (of: Node): of is { path: string } =>
    "path" in of && !("lambda" in of);
  const noValue = (of: Node) => {
    const type = isPath(of) ? typeOfNode(of) : null;
    return !!type && [NAVIGATION, COMPLEX].includes(type);
  };
  const checkNoValue = (op: string, side: Node, other: Node) => {
    if (!isPath(side) || !(noValue(side) || isList(typeOfNode(side)))) return;
    if (
      !["eq", "ne"].includes(op) ||
      !("literal" in other) ||
      other.literal !== null
    )
      throw new Error(`${side.path} has no value: compare it with null`);
  };
  if ("lambda" in node) {
    const { scope, rest } = pathStart(node.path, root, variables);
    const items = scope && rest ? scope.collection(rest) : undefined;
    if (node.variable && node.predicate) {
      const inner: Variables = new Map(variables).set(node.variable, {
        scope: items,
        item: scope && rest ? scope.itemType(rest) : "",
      });
      checkPaths(node.predicate, root, inner);
      checkCondition(node.predicate, root, inner);
    }
  } else if ("path" in node) {
    pathType(node.path, root, variables);
  } else if ("op" in node) {
    check(node.left);
    check(node.right);
    if (node.op === "and" || node.op === "or") {
      condition(node.left);
      condition(node.right);
      return;
    }
    if (COMPARISONS.includes(node.op)) {
      checkText(node.left, node.right);
      checkText(node.right, node.left);
      checkEnums(node.left, node.right);
    }
    checkNoValue(node.op, node.left, node.right);
    checkNoValue(node.op, node.right, node.left);
    if (node.op === "has" && !("enumType" in node.left && node.left.enumType)) {
      const type = typeOfNode(node.left);
      if (type?.startsWith("Edm."))
        throw new Error(`has needs an enum, not ${type}`);
    }
  } else if ("in" in node) {
    check(node.left);
    node.list.forEach(check);
    checkNoValue("in", node.left, node.left);
    for (const item of node.list) {
      checkText(item, node.left);
      checkEnums(item, node.left);
      checkNoValue("in", item, node.left);
    }
  } else if ("expr" in node) {
    check(node.expr);
    if ("not" in node) condition(node.expr);
  } else if ("func" in node) {
    node.args.forEach(check);
    for (const arg of node.args)
      if (isPath(arg) && noValue(arg))
        throw new Error(`${node.func} takes a value, and ${arg.path} has none`);
  }
}

// The Edm type each function gives; round, floor and ceiling give their argument's
const ROUNDING = ["round", "floor", "ceiling"];

// The spec's functions that aren't implemented (names are lower-cased when tokenized)
const UNSUPPORTED_FUNCTIONS = [
  "cast",
  "isof",
  "fractionalseconds",
  "totaloffsetminutes",
  "totalseconds",
  "mindatetime",
  "maxdatetime",
  "matchespattern",
];

// How many arguments a function takes, at least and at most: one unless it's here
const FUNCTION_ARGUMENTS: Record<string, [number, number]> = {
  now: [0, 0],
  substringof: [2, 2],
  contains: [2, 2],
  startswith: [2, 2],
  endswith: [2, 2],
  concat: [2, 2],
  indexof: [2, 2],
  substring: [2, 3],
  replace: [3, 3],
};

// Checked when it's read, so a mistake is a 400 even when no row gets to it
function checkArguments(name: string, count: number): void {
  const [min, max] = own(FUNCTION_ARGUMENTS, name) ?? [1, 1];
  if (count < min || count > max)
    throw new Error(
      `${name} takes ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? "" : "s"}, not ${count}`,
    );
}

const FUNCTION_TYPES: Record<string, string> = {
  substringof: "Edm.Boolean",
  contains: "Edm.Boolean",
  startswith: "Edm.Boolean",
  endswith: "Edm.Boolean",
  tolower: "Edm.String",
  toupper: "Edm.String",
  trim: "Edm.String",
  concat: "Edm.String",
  substring: "Edm.String",
  replace: "Edm.String",
  length: "Edm.Int32",
  indexof: "Edm.Int32",
  year: "Edm.Int32",
  month: "Edm.Int32",
  day: "Edm.Int32",
  hour: "Edm.Int32",
  minute: "Edm.Int32",
  second: "Edm.Int32",
  date: "Edm.Date",
  time: "Edm.TimeOfDay",
  now: "Edm.DateTimeOffset",
};

// The type an expression gives, known before any row is read: $compute declares a property
// of it. typeOf gives a property path's type. Null for the null literal alone.
function expressionType(
  node: Node,
  typeOf: (path: string) => string,
): string | null {
  if ("literal" in node) return node.type;
  if ("lambda" in node || "not" in node || "in" in node) return "Edm.Boolean";
  if ("path" in node) return typeOf(node.path);
  if ("these" in node)
    throw new Error("$these/aggregate(...) is only allowed in $apply");
  if ("neg" in node) {
    const type = expressionType(node.expr, typeOf);
    return arithmeticType("sub", type, type);
  }
  if ("func" in node) {
    const args = node.args.map((a) => expressionType(a, typeOf));
    if (ROUNDING.includes(node.func))
      return args[0] && isNumericType(args[0]) ? args[0] : "Edm.Double";
    const type = FUNCTION_TYPES[node.func];
    if (!type) throw new Error(`Unsupported function ${node.func}`);
    return type;
  }
  const left = expressionType(node.left, typeOf);
  const right = expressionType(node.right, typeOf);
  if (
    ["and", "or", "eq", "ne", "gt", "ge", "lt", "le", "has"].includes(node.op)
  )
    return "Edm.Boolean";
  for (const type of [left, right])
    if (type !== null && !isNumericType(type))
      throw new Error(`${node.op} needs numbers, not ${type}`);
  return arithmeticType(node.op, left, right);
}

export {
  FUNCTION_TYPES,
  ROUNDING,
  UNSUPPORTED_FUNCTIONS,
  checkArguments,
  checkCondition,
  checkPaths,
  expressionType,
};

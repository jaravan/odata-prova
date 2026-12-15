// The mock rules of config.json (see config.ts), checked against the model and resolved per
// entity set: which rule each property of each set follows. Done at startup, so a mistake
// shows there, with how to fix it, and not as data that quietly ignores the rule.
//
// A rule in the model's own config.json that doesn't fit is an error. One in a shared file
// (extends) that names a set or property this model doesn't have is skipped: a shared file
// serves many models. A "Set.Property" rule wins over a "Property" rule for that set.

import type { EntityType, Model, Property } from "./model.ts";
import {
  configError,
  parseMockValue,
  type MockRule,
  type MockValue,
} from "./config.ts";
import type { Store } from "./store.ts";
import { SAP_FIELDS } from "./sap-fields.ts";
import { foreignKeys } from "./mock-keys.ts";
import { own } from "./query.ts";
import { propToInternal } from "./types.ts";

// Per entity set, per property ("Status", or "Address/City" for a complex property's member)
export type MockRules = Record<string, Record<string, MockRule>>;

const INT_MAX: Record<string, number> = {
  "Edm.Byte": 255,
  "Edm.SByte": 127,
  "Edm.Int16": 32767,
  "Edm.Int32": 2147483647,
  "Edm.Int64": Number.MAX_SAFE_INTEGER,
};
const INT_MIN: Record<string, number> = {
  "Edm.Byte": 0,
  "Edm.SByte": -128,
  "Edm.Int16": -32768,
  "Edm.Int32": -2147483648,
  "Edm.Int64": Number.MIN_SAFE_INTEGER,
};

// Why the number n can't go into prop, of type: an integer's range, or the digits a Decimal's
// Precision leaves before its point; undefined when it can
function numberMisfit(
  n: number,
  prop: Property,
  type: string,
): string | undefined {
  if (type in INT_MAX) {
    if (!Number.isInteger(n))
      return `${n} isn't a whole number, ${prop.name} is ${type}`;
    if (n < INT_MIN[type] || n > INT_MAX[type])
      return `${n} can't fit ${type} (${INT_MIN[type]} to ${INT_MAX[type]})`;
  }
  if (type === "Edm.Decimal" && /^\d+$/.test(prop.precision ?? "")) {
    const room = Number(prop.precision) - (Number(prop.scale) || 0);
    const digits =
      Math.abs(n) < 1 ? 0 : Math.floor(Math.log10(Math.abs(n))) + 1;
    if (digits > room)
      return `${n} has ${digits} digits before the point, ${prop.name} has room for ${room} (Precision ${prop.precision})`;
  }
  return undefined;
}

const NUMBERS = [
  ...Object.keys(INT_MAX),
  "Edm.Decimal",
  "Edm.Double",
  "Edm.Single",
];
const DATES = ["Edm.Date", "Edm.DateTimeOffset"];

// The built-in rules (see sap-fields.ts), read as a shared file's: skipped where they don't
// apply
const BUILTIN: MockRule[] = Object.entries(SAP_FIELDS).map(
  ([key, written]) => ({
    key,
    path: key,
    value: parseMockValue(written, `built-in "${key}"`),
    file: "built-in",
    shared: true,
    builtin: true,
  }),
);

// Whether a built-in rule's running number suits prop: a number, or a text of at most 12, an
// ID's length. A longer text is a name (a Supplier of 100 is the company's), which the
// generator fills in better.
function idSized(rule: MockRule, prop: Property): boolean {
  if (rule.value.kind !== "count") return true;
  const type = prop.elementType || prop.type;
  if (type !== "Edm.String") return true;
  const max = Number(prop.maxLength);
  return max > 0 && max <= 12;
}

// Edit distance, for "Did you mean"
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return row[b.length];
}

// ' Did you mean "Status"?', for the closest of names to name, or "" when none is close
function suggest(name: string, names: string[]): string {
  const lower = name.toLowerCase();
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(name.length / 3)) + 1;
  for (const candidate of new Set(names)) {
    const d = distance(lower, candidate.toLowerCase());
    if (d < bestDistance) [best, bestDistance] = [candidate, d];
  }
  return best ? ` Did you mean "${best}"?` : "";
}

const find = <T extends { name: string }>(items: T[], name: string) =>
  items.find((i) => i.name.toLowerCase() === name.toLowerCase());

// Why the rule's value can't go into prop, or undefined when it can. rows: how many rows a
// set gets, which a running number counts up to (0: not known)
function misfit(
  rule: MockRule,
  prop: Property,
  isKey: boolean,
  rows: number,
): string | undefined {
  const value = rule.value;
  const type = prop.elementType || prop.type;
  const max = Number(prop.maxLength);
  if (isKey && value.kind !== "count") {
    const width = Math.min(max > 0 ? max : 10, 10);
    return `a key needs a running number, so every row's is different: e.g. "${"#".repeat(width)}"`;
  }
  if (prop.complexType)
    return `${prop.name} holds ${prop.isCollection ? "complex values" : "a complex value"}: give a rule for a member instead, e.g. "${prop.name}/${Object.keys(prop.complexType.properties)[0]}"`;
  // A collection of values: each of them follows the rule
  if (prop.isCollection) prop = { ...prop, isCollection: false };

  switch (value.kind) {
    case "count": {
      const written = `${value.prefix}${"#".repeat(value.width)}${value.suffix}`;
      // The last row's, which has more digits than #s when they run out: "45##" at row 120
      const last = `${value.prefix}${String(rows).padStart(value.width, "0")}${value.suffix}`;
      const runsOut = `"${written}" runs out of #s before row ${rows} (--mock-rows), which gets ${last}`;
      if (type === "Edm.String") {
        if (max > 0 && written.length > max)
          return `"${written}" is ${written.length} long, MaxLength is ${max}`;
        return max > 0 && last.length > max
          ? `${runsOut}, ${last.length} long, and MaxLength is ${max}`
          : undefined;
      }
      if (!NUMBERS.includes(type))
        return `a running number is for text or number properties, ${prop.name} is ${type}`;
      if (!/^\d*$/.test(value.prefix + value.suffix))
        return `"${written}" has text around its #s, and ${prop.name} is a number (${type})`;
      if (!(type in INT_MAX)) {
        const top = Math.max(
          Number(`${value.prefix}${"9".repeat(value.width)}${value.suffix}`),
          Number(last),
        );
        const wrong = numberMisfit(top, prop, type);
        return wrong && `"${written}" counts to ${top}: ${wrong}`;
      }
      if (
        Number(`${value.prefix}${"9".repeat(value.width)}${value.suffix}`) >
        INT_MAX[type]
      )
        return `"${written}" can't fit ${type} (at most ${INT_MAX[type]})`;
      if (Number(last) > INT_MAX[type])
        return `${runsOut}, and ${type} holds at most ${INT_MAX[type]}`;
      return undefined;
    }
    case "range":
      if (type === "Edm.String") {
        // Its longest value: either end, as numberIn writes it ("0.5..2.25": 2.25), or a date
        const decimals = Math.max(
          ...[value.min, value.max].map((s) => s.split(".")[1]?.length ?? 0),
        );
        const longest = Math.max(
          ...[value.min, value.max].map((s) =>
            value.type === "date"
              ? s.length
              : Number(s).toFixed(decimals).length,
          ),
        );
        return max > 0 && longest > max
          ? `"${value.min}..${value.max}" gives values ${longest} long, MaxLength is ${max}`
          : undefined;
      }
      if (value.type === "number" && !NUMBERS.includes(type))
        return `"${value.min}..${value.max}" is a range of numbers, ${prop.name} is ${type}`;
      if (value.type === "date" && !DATES.includes(type))
        return `"${value.min}..${value.max}" is a range of dates, ${prop.name} is ${type}`;
      if (value.type === "number") {
        if (
          type in INT_MAX &&
          (!/^-?\d+$/.test(value.min) || !/^-?\d+$/.test(value.max))
        )
          return `"${value.min}..${value.max}" has decimals, ${prop.name} is ${type}`;
        for (const end of [value.min, value.max]) {
          const wrong = numberMisfit(Number(end), prop, type);
          if (wrong) return `"${value.min}..${value.max}": ${wrong}`;
        }
      }
      return undefined;
    default: {
      const values =
        value.kind === "list"
          ? value.values
          : value.kind === "codes"
            ? value.codes.map(([code]) => code)
            : [value.value];
      for (const v of values) {
        if (prop.enumType && v !== null) {
          const member = prop.enumType.members.find(
            (m) => m.name === String(v),
          );
          if (!member)
            return `${JSON.stringify(v)} isn't a member of ${prop.enumType.name}: ${prop.enumType.members.map((m) => m.name).join(", ")}`;
          continue;
        }
        let internal;
        try {
          internal = propToInternal(v, prop);
        } catch {
          // A whole number out of its type's range, or a decimal with too many digits, says
          // how far off it is
          const wrong =
            v !== null &&
            NUMBERS.includes(type) &&
            (type === "Edm.Decimal" || Number.isInteger(Number(v)))
              ? numberMisfit(Number(v), prop, type)
              : undefined;
          return (
            wrong ?? `${JSON.stringify(v)} doesn't fit ${prop.name} (${type})`
          );
        }
        // "" too: in a rule, that's a value left out rather than a blank to generate
        if ((internal === null || internal === "") && !prop.nullable)
          return `${prop.name} can't be empty (Nullable="false")`;
        const wrong =
          v !== null && NUMBERS.includes(type)
            ? numberMisfit(Number(v), prop, type)
            : undefined;
        if (wrong) return wrong;
        if (type === "Edm.String" && max > 0 && String(v ?? "").length > max)
          return `${JSON.stringify(v)} is ${String(v).length} long, MaxLength is ${max}`;
      }
      return undefined;
    }
  }
}

// The rules, resolved per entity set, for rows rows a set (0: not known); throws, listing
// every mistake in the model's own file
function resolveMockRules(
  model: Model,
  ownRules: MockRule[],
  rows = 0,
): MockRules {
  // The built-in ones first, so any other rule for the same property wins
  const rules = [...BUILTIN, ...ownRules];
  const sets = Object.values(model.entitySets);
  const typeOf = (set: string): EntityType =>
    model.entityTypes[model.entitySets[set].entityType];
  // The foreign keys of each set: their values come from the row they point at
  const fkProps = Object.create(null) as Record<string, Set<string>>;
  const parentProps = Object.create(null) as Record<string, Set<string>>;
  for (const fk of foreignKeys(model))
    for (const p of fk.props) {
      (fkProps[fk.set] ??= new Set()).add(p);
      if (fk.principal !== fk.set) (parentProps[fk.set] ??= new Set()).add(p);
    }
  // The key parts a set's rows make, not their parent's: one of them counts up (see
  // countedPart in generate.ts), so it alone needs a running number
  const ownKeys = (set: string) =>
    typeOf(set).keys.filter((k) => !parentProps[set]?.has(k));

  const resolved = Object.create(null) as MockRules;
  const specific = new Set<string>(); // "set path" set by a Set.Property rule
  const errors: string[] = [];
  // A rule on every set: the sets it can't fit, and whether it fits any
  const unfit = new Map<MockRule, string[]>();
  const applied = new Set<MockRule>();

  for (const rule of rules) {
    // Only the model's own file's: a shared file's rule that doesn't apply here is skipped
    const fail = (message: string) => {
      if (!rule.shared) errors.push(`mock "${rule.key}": ${message}`);
    };
    const [propName, memberName, ...more] = rule.path.split("/");
    if (more.length) {
      fail(
        `a rule goes at most one level into a complex property: "Address/City"`,
      );
      continue;
    }

    // The sets it's for: the one it names, or every set whose type has the property
    let targets: string[];
    if (rule.set) {
      const es = find(sets, rule.set);
      if (!es) {
        fail(
          `no such entity set.${suggest(
            rule.set,
            sets.map((s) => s.name),
          )}`,
        );
        continue;
      }
      targets = [es.name];
    } else {
      targets = sets
        .filter((es) =>
          find(Object.values(typeOf(es.name).properties), propName),
        )
        .map((es) => es.name);
      if (!targets.length) {
        const all = Object.values(model.entityTypes).flatMap((t) =>
          Object.keys(t.properties),
        );
        fail(
          `no entity set has a property ${propName}.${suggest(propName, all)}`,
        );
        continue;
      }
    }

    for (const set of targets) {
      const type = typeOf(set);
      const prop = find(Object.values(type.properties), propName);
      if (!prop) {
        fail(
          `${set} has no property ${propName}.${suggest(propName, Object.keys(type.properties))}`,
        );
        continue;
      }
      let target = prop;
      if (memberName !== undefined) {
        const members = Object.values(prop.complexType?.properties ?? {});
        const member = find(members, memberName);
        if (!prop.complexType || !member) {
          fail(
            prop.complexType
              ? `${prop.complexType.name} has no member ${memberName}.${suggest(
                  memberName,
                  members.map((m) => m.name),
                )}`
              : `${prop.name} isn't a complex property, it has no members`,
          );
          continue;
        }
        target = member;
      }
      const path =
        memberName === undefined ? prop.name : `${prop.name}/${target.name}`;

      // A foreign key follows the row it points at
      if (memberName === undefined && fkProps[set]?.has(prop.name)) {
        if (rule.set)
          fail(
            `${prop.name} is a foreign key: its value comes from the row it points at, so a rule can't set it`,
          );
        continue;
      }
      const isKey =
        memberName === undefined &&
        type.keys.includes(prop.name) &&
        ownKeys(set).length === 1;
      if (rule.builtin && !idSized(rule, target)) continue;
      // A code list on a key that is that property alone gives the set a row per code (a value
      // help); one under a parent would give each parent the same rows' keys
      const codeRows =
        isKey && rule.value.kind === "codes" && type.keys.length === 1;
      const wrong =
        isKey && rule.value.kind === "codes" && !codeRows
          ? `a code list gives a row per code only for a key of one property, ${set}'s is ${type.keys.join(", ")}`
          : misfit(rule, target, isKey && !codeRows, rows);
      if (wrong) {
        // A rule on every set skips a set it can't fit, unless it fits none (see below)
        if (rule.set) fail(wrong);
        else unfit.set(rule, [...(unfit.get(rule) ?? []), `${set}: ${wrong}`]);
        continue;
      }
      const at = `${set} ${path}`;
      if (!rule.set && specific.has(at)) continue;
      if (rule.set) specific.add(at);
      (resolved[set] ??= Object.create(null))[path] = rule;
      applied.add(rule);
    }
  }
  // A key named ID, Id, Number or Key takes the built-in rule of its entity type's name:
  // PurchaseOrder.ID, or RAP's A_PurchaseOrderType.ID, that of "PurchaseOrder"
  for (const es of sets) {
    const type = typeOf(es.name);
    const name = type.name.replace(/^[ACI]_/, "").replace(/Type$/, "");
    const rule = BUILTIN.find(
      (r) => r.key.toLowerCase() === name.toLowerCase(),
    );
    if (!rule) continue;
    for (const k of type.keys) {
      const prop = type.properties[k];
      if (
        /^(id|number|key)$/i.test(k) &&
        !resolved[es.name]?.[k] &&
        !fkProps[es.name]?.has(k) &&
        idSized(rule, prop) &&
        !misfit(rule, prop, true, rows)
      )
        (resolved[es.name] ??= Object.create(null))[k] = rule;
    }
  }
  // A key of several parts needs one that counts up: with a value for each, every row's key
  // would be the same
  for (const es of sets) {
    const parts = ownKeys(es.name);
    const ruled = parts.map((k) => resolved[es.name]?.[k]);
    const last = ruled.findLast((r) => r && !r.shared);
    if (
      parts.length > 1 &&
      last &&
      ruled.every((r) => r && r.value.kind !== "count")
    )
      errors.push(
        `mock "${last.key}": ${es.name}'s key (${parts.join(", ")}) needs a running number in one of its parts, so every row's is different: e.g. "${parts.at(-1)}": "${"#".repeat(Math.min(Number(typeOf(es.name).properties[parts.at(-1)!].maxLength) || 10, 10))}"`,
      );
  }
  // A rule on every set that fits none of them is a mistake: say why, for each
  for (const [rule, why] of unfit)
    if (!applied.has(rule) && !rule.shared)
      errors.push(`mock "${rule.key}": ${why.join("; ")}`);
  // The file once, each mistake on a line of its own
  if (errors.length) {
    const file = rules.find((r) => !r.shared)!.file;
    const count =
      errors.length === 1
        ? "a mock rule that doesn't"
        : `${errors.length} mock rules that don't`;
    throw configError(
      `${file}: ${count} fit the model:\n${errors.map((e) => `  ${e}`).join("\n")}`,
    );
  }
  return resolved;
}

// What each set's properties get, whatever file a rule came from: rules as they're compared,
// and saved with a state (see persistence.ts)
function ruleValues(
  rules: MockRules,
): Record<string, Record<string, MockValue>> {
  return Object.fromEntries(
    Object.entries(rules).map(([set, props]) => [
      set,
      Object.fromEntries(
        Object.entries(props).map(([p, rule]) => [p, rule.value]),
      ),
    ]),
  );
}

// What Store.regenerate did, a line per set for the log: the sets regenerated, and the ones
// kept although their generation changed, with how to regenerate them anyway (again)
function regenerationNotes(
  store: Store,
  { regenerated, kept, stale }: ReturnType<Store["regenerate"]>,
  again: string,
): string[] {
  const lines = regenerated.map((set) => `  ${set}: regenerated`);
  for (const set of store.generated) {
    if (regenerated.includes(set)) continue;
    const by = own(kept, set);
    if (by)
      lines.push(
        `  ${set}: kept, ${by} refers to it and ${store.hasChanges(by) ? "has your changes" : "is from a data file"} (${again})`,
      );
    else if (stale.includes(set))
      lines.push(`  ${set}: has your changes, kept (${again})`);
  }
  return lines;
}

export { resolveMockRules, suggest, ruleValues, regenerationNotes };

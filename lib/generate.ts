// Mock rows for the entity sets that have no seed file, generated from the model alone.
//
// The data is deterministic: each entity set's random numbers are seeded from its name, so
// every restart (and every CI run) sees the same rows. What makes it usable, not just random:
//   - values fit their property: MaxLength, Precision and Scale, enum members, complex types
//   - property names pick plausible values: *Currency -> EUR, *Email -> an address, ...
//   - the values that go together agree: a row's city, postal code, region, country,
//     currency, language and company code come from one location, its product and unit
//     from one product, its names and email addresses from one person (see Anchors in
//     mock-anchors.ts)
//   - foreign keys hold the keys of real rows, so navigation and $expand return something.
//     When the foreign key is part of the key (an order's items), the rest of the key counts
//     up per parent: items 00010, 00020 of one order, 00010 of the next (an item number
//     counts by 10, as SAP's do; see mock-keys.ts).
//   - an SAP document's values agree too: its type, number range and transaction, its
//     posting key, users, org units, fiscal period, and its currencies at the ECB's rates
//   - items agree with their header: they take its currency, exchange rate, company code and
//     plant, and its total is the sum of theirs, when it's clear which properties those are
//     (see mock-documents.ts)
//   - an amount has its currency's decimals: none in JPY, three in KWD (see inCurrency)
//
// This file runs the passes, in order (see generateData). The values come from the mock-*.ts
// modules: mock-samples (the sample data), mock-anchors (randomness and a row's anchors),
// mock-keys, mock-text and mock-values (keys, texts, numbers and dates), mock-documents
// (headers, items and currencies) and mock-sources (where a value comes from, for --explain).
// Values are produced in the store's internal representation (see types.ts).

import type {
  EntityType,
  LinkSet,
  Model,
  Property,
  PropertyValue,
  Row,
} from "./model.ts";
import type { MockRules } from "./mock-rules.ts";
import { own } from "./query.ts";
import { propToInternal } from "./types.ts";
import {
  anchors,
  int,
  measuresOf,
  pad,
  pick,
  random,
  ruleFor,
  type Anchors,
} from "./mock-anchors.ts";
import {
  copyForeignKey,
  countedPart,
  foreignKeys,
  generationOrder,
  isItemNumber,
  isKeyPart,
  keyCtx,
  keyValue,
  numberedByType,
  type ForeignKey,
} from "./mock-keys.ts";
import { fit } from "./mock-text.ts";
import {
  amountsOf,
  asNumber,
  inCurrency,
  propertyValue,
  ruleValue,
  toTarget,
} from "./mock-values.ts";
import {
  convertedAmounts,
  currencyPair,
  foreignCurrencies,
  headerTotals,
  itemsInherit,
  type CurrencyPair,
} from "./mock-documents.ts";

// The most rows generated under one parent (see generateData): an order's items
const ITEMS_PER_PARENT = 5;

// data: every entity set's rows so far (seeded ones included, the missing ones empty).
// Returns { <set>: rows } for each set in `sets`, `rows` per set at most: rows whose key
// comes out the same as an earlier one are dropped (a key made only of foreign keys can
// run out of combinations).
function generateData(
  model: Model,
  data: Record<string, Row[]>,
  sets: string[],
  rows: number,
  rules: MockRules = {},
): Record<string, Row[]> {
  const fks = foreignKeys(model);
  const all = Object.assign(Object.create(null) as Record<string, Row[]>, data);
  const rngs = Object.fromEntries(
    sets.map((set) => [set, random(`${model.container.namespace}/${set}`)]),
  );
  const typeOf = (set: string) =>
    model.entityTypes[model.entitySets[set].entityType];
  const keyFksDone = new Set<ForeignKey>();
  // The anchors of a row whose key has parts of its own besides its number (see countedPart),
  // so its other properties agree with them: a CompanyCode key and the row's currency
  const anchorsOf = new Map<Row, Anchors>();

  // Keys first, parents before children, so a child's key can hold its parent's
  for (const set of generationOrder(model, sets, fks)) {
    const type = typeOf(set);
    const rng = rngs[set];
    const keyFks = fks.filter(
      (fk) =>
        fk.set === set && isKeyPart(model, fk) && all[fk.principal]?.length,
    );
    keyFks.forEach((fk) => keyFksDone.add(fk));
    const free = type.keys.filter(
      (k) => !keyFks.some((fk) => fk.props.includes(k)),
    );
    const counted = countedPart(rules, set, free);
    // A number in its type's range: the row keeps the type it was numbered by
    const byType =
      counted !== undefined &&
      numberedByType(type.properties[counted], ruleFor(rules, set, counted));
    const seqs = new Map<string, number>();
    const seen = new Set<string>();
    const out: Row[] = [];
    // A key that is its parent's whole (a product's detail, 1:1): each parent at most once, in
    // order. Picked at random, some would be left out, and a set pointing back at this one
    // (Product.Detail) would point at nothing.
    const sole =
      keyFks.length === 1 &&
      type.keys.every((k) => keyFks[0].props.includes(k));
    // A key that is its parent's and a number of its own (an order's items): 1 to 5 under each
    // parent, rather than rows spread at random, which would leave some parents with none, as
    // no SAP document is. The parent of each row, in order.
    const under =
      keyFks.length === 1 && !sole
        ? all[keyFks[0].principal].flatMap((p) =>
            Array<Row>(1 + int(rng, ITEMS_PER_PARENT)).fill(p),
          )
        : undefined;
    // A key that a code list gives (a value help: AccountingDocumentType): a row per code, in
    // order, so the value help offers what the other sets hold
    const keyRule =
      type.keys.length === 1 && !keyFks.length
        ? ruleFor(rules, set, type.keys[0])
        : undefined;
    const codes =
      keyRule?.value.kind === "codes" ? keyRule.value.codes : undefined;
    const count = codes
      ? codes.length
      : under
        ? under.length
        : sole
          ? Math.min(rows, all[keyFks[0].principal].length)
          : rows;
    for (let i = 0; i < count; i++) {
      const row: Row = {};
      for (const fk of keyFks)
        copyForeignKey(
          row,
          fk,
          under
            ? under[i]
            : sole
              ? all[fk.principal][i]
              : pick(rng, all[fk.principal]),
        );
      const parent = JSON.stringify(type.keys.map((k) => row[k]));
      const seq = (seqs.get(parent) || 0) + 1;
      seqs.set(parent, seq);
      // The other parts' values follow the row, as its other properties do (see below)
      const rowAnchors = anchors(rng, i + 1, count);
      if (free.length > 1 || byType) anchorsOf.set(row, rowAnchors);
      for (const k of type.keys) {
        if (Object.hasOwn(row, k)) continue;
        const prop = type.properties[k];
        if (k !== counted) {
          row[k] =
            propertyValue({
              prop,
              rng,
              index: i + 1,
              typeName: type.name,
              measures: measuresOf(type.properties),
              anchors: rowAnchors,
              rules: own(rules, set) ?? {},
              path: "",
            }) ?? keyValue(prop, seq, rng);
          continue;
        }
        // A rule's running number, as written: "####0" counts by 10 itself. Any other rule
        // can't make the key unique, so the counted part keeps its number (see mock-rules.ts).
        const rule = ruleFor(rules, set, k);
        row[k] = codes
          ? propToInternal(codes[i][0], prop)
          : rule?.value.kind === "count"
            ? ruleValue(keyCtx(prop, rng, seq), rule.value, seq)
            : byType
              ? rowAnchors.documentType().range + pad(seq, 8)
              : keyValue(
                  prop,
                  keyFks.length && isItemNumber(prop) ? seq * 10 : seq,
                  rng,
                );
      }
      const key = JSON.stringify(type.keys.map((k) => row[k]));
      // A key that couldn't be made (joined to a column its parent doesn't have): no row,
      // which no request could find, nor a data file hold
      if (type.keys.some((k) => row[k] === null || row[k] === undefined))
        continue;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
    all[set] = out;
  }

  // Then the other properties. A flag's text says Yes or No as the flag does, and a code's
  // text is its code list's for it, unless a mock rule sets the text.
  for (const set of sets) {
    const type = typeOf(set);
    const flagTexts = Object.values(type.properties).flatMap((text) => {
      const flag = flagOf(type, text);
      return flag && !ruleFor(rules, set, text.name) ? [{ text, flag }] : [];
    });
    const codeTexts = Object.values(type.properties).flatMap((text) => {
      const code = codeOf(type, text, rules, set);
      if (!code || ruleFor(rules, set, text.name)) return [];
      // The text of each code, as the code's property holds it ("01", or 1 for a number)
      const value = ruleFor(rules, set, code.name)!.value;
      const texts = new Map(
        value.kind === "codes"
          ? value.codes.map(([k, t]) => [String(propToInternal(k, code)), t])
          : [],
      );
      return [{ text, code, texts }];
    });
    const targeted = toTarget(type, rules, set);
    all[set].forEach((row, i) => {
      const rowAnchors =
        anchorsOf.get(row) ?? anchors(rngs[set], i + 1, all[set].length);
      // Kept for what follows the row's date later (see rateOn)
      anchorsOf.set(row, rowAnchors);
      for (const prop of Object.values(type.properties)) {
        if (Object.hasOwn(row, prop.name)) continue;
        row[prop.name] = propertyValue({
          prop,
          rng: rngs[set],
          index: i + 1,
          typeName: type.name,
          measures: measuresOf(type.properties),
          anchors: rowAnchors,
          rules: own(rules, set) ?? {},
          path: "",
        });
      }
      for (const { text, flag } of flagTexts)
        row[text.name] = fit(row[flag.name] ? "Yes" : "No", text.maxLength);
      for (const { value, target, base } of targeted) {
        const [v, t] = [Number(row[value.name]), Number(row[target.name])];
        if (
          row[value.name] !== null &&
          Number.isFinite(v) &&
          Number.isFinite(t)
        )
          row[value.name] = asNumber(value, (v / base) * t);
      }
      for (const { text, code, texts } of codeTexts) {
        const t = texts.get(String(row[code.name]));
        if (t !== undefined) row[text.name] = fit(t, text.maxLength);
      }
    });
  }

  // Then the foreign keys outside the key, which may point anywhere, including at the same
  // set. One that overlaps the key and was not filled above (a cycle, or a set pointing at
  // itself) is left as generated: copying into it could make two keys the same.
  for (const fk of fks) {
    if (
      keyFksDone.has(fk) ||
      !sets.includes(fk.set) ||
      !all[fk.principal]?.length
    )
      continue;
    if (fk.props.some((p) => typeOf(fk.set).keys.includes(p))) continue;
    for (const row of all[fk.set])
      copyForeignKey(row, fk, pick(rngs[fk.set], all[fk.principal]));
  }

  // Last, items agree with their header. Generated items take its currency, exchange rate,
  // company code and plant. Then every generated amount gets its currency's decimals, now
  // that each row has the currency it keeps; an amount a mock rule sets keeps the rule's
  // value. Then a generated header totals its items, generated or not (regenerated alone, see Store.regenerate).
  // A code's text, where no code list gives it, is the same for the same code: the first
  // row's. Before items take their header's, so they take a pair that agrees.
  for (const set of sets) {
    const type = typeOf(set);
    for (const text of Object.values(type.properties)) {
      const code = pairedCode(type, text, rules, set, fks);
      if (!code) continue;
      const first = new Map<string, PropertyValue>();
      for (const row of all[set]) {
        const value = row[code.name];
        if (value === null || value === undefined) continue;
        const k = JSON.stringify(value);
        if (first.has(k)) row[text.name] = first.get(k)!;
        else first.set(k, row[text.name]);
      }
    }
  }
  // A document in a foreign currency now and then, before items take their header's
  const pairs = new Map<string, CurrencyPair>();
  for (const set of sets) {
    const pair = currencyPair(typeOf(set), rules, set);
    if (!pair) continue;
    pairs.set(set, pair);
    foreignCurrencies(all[set], pair, rngs[set], anchorsOf);
  }
  const headed = fks.filter((fk) => isKeyPart(model, fk));
  for (const fk of headed)
    if (sets.includes(fk.set)) itemsInherit(model, all, fk, rules);
  for (const set of sets) {
    const amounts = amountsOf(typeOf(set)).filter(
      ({ amount }) => !ruleFor(rules, set, amount.name),
    );
    for (const row of all[set])
      for (const { amount, currency } of amounts)
        row[amount.name] = inCurrency(amount, row[amount.name], row[currency]);
    const pair = pairs.get(set);
    if (pair) convertedAmounts(all[set], pair, rngs[set], anchorsOf);
  }
  for (const fk of headed)
    if (sets.includes(fk.principal)) headerTotals(model, all, fk, rules);

  return Object.fromEntries(sets.map((set) => [set, all[set]]));
}

// The flag a text of type shows: IsBlockedText, IsBlocked_Text or BlockedTxt is the text of
// a boolean IsBlocked
function flagOf(type: EntityType, text: Property): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name)
  )
    return undefined;
  const base = /^(.+?)_?(text|txt)$/i.exec(text.name)?.[1].toLowerCase();
  if (!base) return undefined;
  return Object.values(type.properties).find(
    (p) =>
      p.type === "Edm.Boolean" &&
      !p.isCollection &&
      [base, `is${base}`].includes(p.name.toLowerCase()),
  );
}

// The code whose text a property of type is, when a code list (a mock rule, see config.ts)
// gives the code: AccountingDocumentTypeName, …Text, …_Text, …Txt, …Desc, …Descr or
// …Description is AccountingDocumentType's
function codeOf(
  type: EntityType,
  text: Property,
  rules: MockRules,
  set: string,
): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name)
  )
    return undefined;
  const base = /^(.+?)_?(name|text|txt|desc|descr|description)$/i
    .exec(text.name)?.[1]
    .toLowerCase();
  const code = Object.values(type.properties).find(
    (p) => p.name.toLowerCase() === base,
  );
  return code && ruleFor(rules, set, code.name)?.value.kind === "codes"
    ? code
    : undefined;
}

// The code whose text a property of type is, when no code list gives the code nor a rule the
// text (see codeOf): CompanyCodeName is CompanyCode's, SupplierName Supplier's. Not a flag's
// (see flagOf), nor a foreign key, which holds what it points at.
function pairedCode(
  type: EntityType,
  text: Property,
  rules: MockRules,
  set: string,
  fks: ForeignKey[],
): Property | undefined {
  if (
    text.type !== "Edm.String" ||
    text.isCollection ||
    type.keys.includes(text.name) ||
    ruleFor(rules, set, text.name) ||
    fks.some((f) => f.set === set && f.props.includes(text.name))
  )
    return undefined;
  const base = /^(.+?)_?(name|text|txt|desc|descr|description)$/i
    .exec(text.name)?.[1]
    .toLowerCase();
  const code = Object.values(type.properties).find(
    (p) =>
      p.name.toLowerCase() === base &&
      p.type !== "Edm.Boolean" &&
      !p.isCollection &&
      !p.complexType,
  );
  return code && ruleFor(rules, set, code.name)?.value.kind !== "codes"
    ? code
    : undefined;
}

// The rows of a link set without a data file (see linkSet in navigations.ts): each row of its
// first end linked to up to three of the second's, never to itself
function generateLinks(
  model: Model,
  data: Record<string, Row[]>,
  set: LinkSet,
): Row[] {
  const rng = random(`${model.container.namespace}/${set.name}`);
  const [from, to] = set.ends;
  const targets = own(data, to.set) ?? [];
  const links: Row[] = [];
  for (const row of own(data, from.set) ?? []) {
    const pool = targets.filter((t) => t !== row);
    for (let n = int(rng, 4); n > 0 && pool.length; n--) {
      const target = pool.splice(int(rng, pool.length), 1)[0];
      const link: Row = {};
      from.columns.forEach((c, i) => (link[c] = row[from.keys[i]]));
      to.columns.forEach((c, i) => (link[c] = target[to.keys[i]]));
      links.push(link);
    }
  }
  return links;
}

export { codeOf, flagOf, generateData, generateLinks, pairedCode };

// What a document's rows agree on beyond one row: items take their header's currency,
// company code and plant, a header totals its items, and a document's two currencies are
// converted at the ECB's rates (see exchange-rates.ts).

import type {
  EntityType,
  Model,
  PrimitiveValue,
  Property,
  Row,
} from "./model.ts";
import type { MockRules } from "./mock-rules.ts";
import { EUR_RATES, PEGGED_TO_USD } from "./exchange-rates.ts";
import { own } from "./query.ts";
import { DATE_FROM, DAY, FOREIGN_CURRENCIES } from "./mock-samples.ts";
import {
  isNumber,
  measuresOf,
  pick,
  ruleFor,
  type Anchors,
  type Rng,
} from "./mock-anchors.ts";
import { typeOfSet, type ForeignKey } from "./mock-keys.ts";
import { fit } from "./mock-text.ts";
import {
  amountsOf,
  currencyDecimals,
  decimalScale,
  fitsPrecision,
  isRate,
} from "./mock-values.ts";

// The one property of props that matches, or undefined when none or several do
function only(
  props: Property[],
  test: (p: Property) => boolean,
): Property | undefined {
  const found = props.filter(test);
  return found.length === 1 ? found[0] : undefined;
}

// What an item adds to its header's total: its price times its quantity, or its amount;
// undefined when its type doesn't say which properties those are, unambiguously
function lineValue(item: EntityType): ((row: Row) => number) | undefined {
  const props = Object.values(item.properties).filter(
    (p) => !item.keys.includes(p.name),
  );
  const measures = measuresOf(item.properties);
  const price = only(props, (p) => isNumber(p) && /price/i.test(p.name));
  const quantity = only(
    props,
    (p) =>
      isNumber(p) &&
      (measures.quantities.has(p.name) || /quantity|qty|menge/i.test(p.name)),
  );
  if (price && quantity)
    return (row) => Number(row[price.name]) * Number(row[quantity.name]);
  const amount = only(
    props,
    (p) => isNumber(p) && /amount|value|total/i.test(p.name),
  );
  if (amount) return (row) => Number(row[amount.name]);
}

// A header's total: its one amount named like a total (TotalAmount, NetValue, GrossAmount)
function headerTotal(header: EntityType): Property | undefined {
  return only(
    Object.values(header.properties),
    (p) => isNumber(p) && /^(total|net|gross).*(amount|value)$/i.test(p.name),
  );
}

// A document's two currencies, as a journal entry has them: the one it's posted in
// (TransactionCurrency, BKPF's Waers next to Hwaer) and its company code's
// (CompanyCodeCurrency, Hwaer), with the rate between them and the amounts in each, paired by
// name: AmountInTransactionCurrency and AmountInCompanyCodeCurrency, Wrbtr and Dmbtr. None
// that a mock rule sets, nor a key.
interface CurrencyPair {
  transaction: Property;
  companyCode: Property;
  rate?: Property;
  amounts: [transaction: Property, companyCode: Property][];
}

// An amount's name without its currency: AmountInTransactionCurrency, DebitAmountInCoCodeCrcy
const amountBase = (name: string) =>
  /^(wrbtr|dmbtr)$/i.test(name)
    ? "btr"
    : name
        .toLowerCase()
        .replace(
          /in(transaction|trans|document|doc|companycode|cocode|local)(currency|crcy)$/,
          "",
        );

function currencyPair(
  type: EntityType,
  rules: MockRules,
  set: string,
): CurrencyPair | undefined {
  const props = Object.values(type.properties).filter(
    (p) =>
      !p.isCollection &&
      !type.keys.includes(p.name) &&
      !ruleFor(rules, set, p.name),
  );
  const named = (re: RegExp) =>
    props.find((p) => p.type === "Edm.String" && re.test(p.name));
  const companyCode = named(/^(companycodecurrency|localcurrency|hwaer)$/i);
  const transaction = named(
    companyCode && /^hwaer$/i.test(companyCode.name)
      ? /^(transactioncurrency|documentcurrency|waers)$/i
      : /^(transactioncurrency|documentcurrency)$/i,
  );
  if (!companyCode || !transaction) return undefined;
  const amounts = amountsOf(type).filter(({ amount }) =>
    props.includes(amount),
  );
  const inCurrency = (p: Property) =>
    amounts.filter((a) => a.currency === p.name).map((a) => a.amount);
  return {
    transaction,
    companyCode,
    rate: props.find((p) => isRate(p)),
    amounts: inCurrency(transaction).flatMap((t) => {
      const c = inCurrency(companyCode).find(
        (c) => amountBase(c.name) === amountBase(t.name),
      );
      return c ? [[t, c] as [Property, Property]] : [];
    }),
  };
}

// What 1 EUR is in a currency
function perEuro(currency: string): number | undefined {
  const ecb = own(EUR_RATES, currency);
  if (ecb !== undefined) return ecb;
  const pegged = own(PEGGED_TO_USD, currency);
  return pegged === undefined ? undefined : pegged * EUR_RATES.USD;
}

// What 1 unit of from is in to on a day (ms): a cross rate through the euro, as SAP converts
// through a base currency, from the ECB's rates of RATES_DATE (see exchange-rates.ts). It
// drifts by the day, up to 2 % either way, the same on the same day, so documents posted on
// different days have different rates, as in a ledger. Undefined for a currency neither
// list knows.
function rateOn(from: string, to: string, day: number): number | undefined {
  if (from === to) return 1;
  const [a, b] = [perEuro(from), perEuro(to)];
  if (a === undefined || b === undefined) return undefined;
  const phase = [...from, ...to].reduce((n, ch) => n + ch.charCodeAt(0), 0);
  const drift = 0.02 * Math.sin(day / DAY / 9 + phase);
  return (b / a) * (1 + drift);
}

// A rate as prop holds it: a decimal to its Scale, a text to five decimals, else six
// significant digits
function rateValue(prop: Property, rate: number): PrimitiveValue {
  if (prop.type === "Edm.Decimal") return rate.toFixed(decimalScale(prop));
  if (prop.type === "Edm.String") return fit(rate.toFixed(5), prop.maxLength);
  return Number(rate.toPrecision(6));
}

// About 1 document in 5 is posted in a foreign currency, at the rate between them on the
// row's date; the others in their company code's, at the rate 1. A currency with no known
// rate gets 0.5 to 2.
function foreignCurrencies(
  rows: Row[],
  pair: CurrencyPair,
  rng: Rng,
  anchorsOf: Map<Row, Anchors>,
): void {
  for (const row of rows) {
    const own = row[pair.companyCode.name];
    if (rng() < 0.2)
      row[pair.transaction.name] = fit(
        pick(
          rng,
          FOREIGN_CURRENCIES.filter((c) => c !== own),
        ),
        pair.transaction.maxLength,
      );
    else row[pair.transaction.name] = own;
    if (!pair.rate) continue;
    const date = anchorsOf.get(row)?.date() ?? DATE_FROM;
    const rate =
      rateOn(String(row[pair.transaction.name]), String(own), date) ??
      0.5 + rng() * 1.5;
    row[pair.rate.name] = rateValue(pair.rate, rate);
  }
}

// An amount in the company code's currency is the transaction's at the row's rate: the same
// in the same currency. Without a rate property, the rate between them on the row's date.
function convertedAmounts(
  rows: Row[],
  pair: CurrencyPair,
  rng: Rng,
  anchorsOf: Map<Row, Anchors>,
): void {
  if (!pair.amounts.length) return;
  for (const row of rows) {
    const [from, to] = [
      String(row[pair.transaction.name]),
      String(row[pair.companyCode.name]),
    ];
    const rate =
      from === to
        ? 1
        : pair.rate
          ? Number(row[pair.rate.name])
          : (rateOn(from, to, anchorsOf.get(row)?.date() ?? DATE_FROM) ??
            0.5 + rng() * 1.5);
    if (!Number.isFinite(rate)) continue;
    const decimals = currencyDecimals(row[pair.companyCode.name]);
    for (const [t, c] of pair.amounts) {
      const n = Number(row[t.name]);
      if (row[t.name] === null || !Number.isFinite(n)) continue;
      const value = totalValue(c, n * rate, decimals);
      if (value !== undefined) row[c.name] = value;
    }
  }
}

// The properties an item takes from its header, as an SAP document's items have them: its
// currency, exchange rate and its date, company code and plant. The ones both have, that
// the metadata marks as a currency or that are named like one of those, and that no mock
// rule sets.
function fromHeader(
  header: EntityType,
  item: EntityType,
  fk: ForeignKey,
  rules: MockRules,
): Property[] {
  const measures = measuresOf(item.properties);
  return Object.values(item.properties).filter(
    (p) =>
      Object.hasOwn(header.properties, p.name) &&
      !fk.props.includes(p.name) &&
      !ruleFor(rules, fk.set, p.name) &&
      (measures.currencies.has(p.name) ||
        isRate(p) ||
        /^(exchangeratedate|wwert)$/i.test(p.name) ||
        (p.type === "Edm.String" &&
          /currency|waers|companycode|bukrs|plant|werks/i.test(p.name))),
  );
}

// A sum, in the store's form of the property's type, with the decimals of its currency;
// undefined when it doesn't fit the property's Precision
function totalValue(
  prop: Property,
  sum: number,
  decimals: number,
): PrimitiveValue | undefined {
  if (prop.type !== "Edm.Decimal")
    return Math.round(sum * 10 ** decimals) / 10 ** decimals;
  const scale = decimalScale(prop);
  const text = Number(sum.toFixed(Math.min(decimals, scale))).toFixed(scale);
  return fitsPrecision(prop, text) ? text : undefined;
}

// The items of a header (fk: their foreign key, part of their key), each with its header
function* itemsWithHeader(
  all: Record<string, Row[]>,
  fk: ForeignKey,
): Generator<[item: Row, header: Row]> {
  const keyOf = (row: Row, props: string[]) =>
    JSON.stringify(props.map((p) => row[p]));
  const headers = new Map(
    (all[fk.principal] ?? []).map((h) => [keyOf(h, fk.principalProps), h]),
  );
  for (const row of all[fk.set]) {
    const h = headers.get(keyOf(row, fk.props));
    if (h) yield [row, h];
  }
}

// Generated items agree with their header: they take its currency, exchange rate, company
// code and plant
// (see fromHeader). A property a mock rule sets keeps the rule's value.
function itemsInherit(
  model: Model,
  all: Record<string, Row[]>,
  fk: ForeignKey,
  rules: MockRules,
): void {
  const inherited = fromHeader(
    typeOfSet(model, fk.principal),
    typeOfSet(model, fk.set),
    fk,
    rules,
  );
  if (!inherited.length) return;
  for (const [row, h] of itemsWithHeader(all, fk))
    for (const p of inherited) row[p.name] = h[p.name];
}

// A generated header's total is the sum of its items', in its currency's decimals. Only when
// it's clear which properties those are (see lineValue, headerTotal); a header with no items
// keeps its total, and so does one whose total a mock rule sets.
function headerTotals(
  model: Model,
  all: Record<string, Row[]>,
  fk: ForeignKey,
  rules: MockRules,
): void {
  const header = typeOfSet(model, fk.principal);
  const line = lineValue(typeOfSet(model, fk.set));
  const total = headerTotal(header);
  if (!line || !total || ruleFor(rules, fk.principal, total.name)) return;
  const currency = amountsOf(header).find(
    ({ amount }) => amount === total,
  )?.currency;
  const sums = new Map<Row, number>();
  for (const [row, h] of itemsWithHeader(all, fk))
    sums.set(h, (sums.get(h) ?? 0) + line(row));
  for (const [h, sum] of sums) {
    const decimals = currency ? currencyDecimals(h[currency]) : 2;
    const value = totalValue(total, sum, decimals);
    if (value !== undefined) h[total.name] = value;
  }
}

export {
  convertedAmounts,
  currencyPair,
  foreignCurrencies,
  fromHeader,
  headerTotal,
  headerTotals,
  itemsInherit,
  lineValue,
  only,
};
export type { CurrencyPair };

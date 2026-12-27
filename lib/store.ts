// In-memory storage for every entity set in the model, seeded from files in <modelDir>/data.
// Seed files are looked up per entity set:
//   data/<EntitySet>.csv | data/<EntitySet>.json
//   data/<Namespace>.<EntityType>.csv | .json    (CAP-style naming, so CAP seed files can be reused)
//   data/<Namespace>-<EntityType>.csv | .json

// CSV is semicolon or comma separated with a header row;
// JSON is an array of objects (see store-files.ts, which reads them).
// Values are converted to the property's Edm type on load, so dates may be written as ISO
// strings.
// An entity set without a seed file starts empty, or with generated rows (see generate.ts).

// One store per model is saved, shared by every protocol that serves it.

import { isEqual } from "./equal.ts";
import { builtin, disk, type ModelFiles } from "./model-files.ts";
import type {
  EntitySet,
  EntityType,
  Key,
  Model,
  Property,
  PropertyValue,
  Row,
} from "./model.ts";
import { joinText, keyText, propToInternal } from "./types.ts";
import { own } from "./query.ts";
import { generateData, generateLinks } from "./generate.ts";
import { foreignKeys } from "./mock-keys.ts";
import type { MockRules } from "./mock-rules.ts";
import { asActive } from "./draft.ts";
import {
  assertUnique,
  ignoredColumns,
  linkRows,
  loadSeedFile,
  seedError,
  unreadFiles,
} from "./store-files.ts";

// A change the store made inside a transaction, with what it takes to undo it. Rows change
// in place, so an update keeps the row's old values of the fields it set (absent: the
// fields the row didn't have), and a remove the row and where it was.
type Change =
  | { op: "insert"; set: string; row: Row }
  | { op: "update"; set: string; row: Row; before: Row; absent: string[] }
  | { op: "remove"; set: string; row: Row; index: number };

// A key as text, as matchesKey compares it
const keyName = (type: EntityType, key: Record<string, unknown>) =>
  JSON.stringify(type.keys.map((k) => keyText(key[k], type.properties[k])));

// The key of a lookup: values compared as navigations compare them (see joinText), by their
// columns' properties where known
const valuesKey = (
  values: PropertyValue[],
  props: (Property | undefined)[] = [],
) => JSON.stringify(values.map((value, i) => joinText(value, props[i])));

// Undoes changes, last first, on data: the store's, or a copy of it (see Store.audit)
function undo(data: Record<string, Row[]>, changes: Change[]): void {
  for (const c of changes.toReversed()) {
    const rows = data[c.set];
    // Undone last first, so it's at the end: indexOf would walk the set for each
    if (c.op === "insert") rows.splice(rows.lastIndexOf(c.row), 1);
    else if (c.op === "remove") rows.splice(c.index, 0, c.row);
    else {
      Object.assign(c.row, c.before);
      for (const name of c.absent) delete c.row[name];
    }
  }
}

// A set's rows, in a few characters: the same as long as they're the same, in the same order.
// Non-finite numbers, which JSON can't hold, by their names.
function fingerprint(rows: readonly Row[]): string {
  const json = JSON.stringify(rows, (_key, value: unknown) =>
    typeof value === "number" && !Number.isFinite(value) ? `$${value}` : value,
  );
  // Without Node there's no persistence, which keeps them, so the text itself does
  const crypto = builtin("node:crypto");
  return crypto
    ? crypto.createHash("sha256").update(json).digest("base64url")
    : json;
}

class Store {
  model: Model;
  // Rows by entity set. Private, and handed out read-only (rows, lookup, sets): a change made
  // anywhere but here would escape rollback and persistence.
  private data: Record<string, Row[]>;
  // What the data files hold that nothing reads, as logged
  warnings: string[] = [];
  // The entity sets whose rows were generated
  generated: string[];
  // The link sets whose rows were generated (see linkSet in navigations.ts)
  generatedLinks: string[];
  // Tests only: checks at the end of each outermost transaction that undoing its log gives
  // back the store as it began. A row changed without going through the store fails it,
  // since its change is in no log: rollback wouldn't undo it, nor persistence save it.
  audit = false;
  // Every change inside a transaction: one outside would escape the log, and with it
  // persistence, which saves what the log holds. Set once the store is seeded.
  transactionsOnly = false;

  // The changes of the open transactions, oldest first; once the outermost commits, its
  // changes until they're settled (see commit)
  private log: Change[] = [];
  private held = false;
  // Where each open transaction begins in the log, outermost first
  private marks: number[] = [];
  // Tests only: the data as the outermost transaction found it (see audit)
  private begun: Record<string, Row[]> | undefined;
  // Rows by the values of some of their columns, per set and columns (see lookup). Built when
  // first asked for, dropped by a change to the set that could move a row between buckets.
  private indexes = new Map<string, Map<string, Map<string, Row[]>>>();
  private keyIndexes = new Map<string, Map<string, Row>>();
  // The sets a saved commit, or a write outside a transaction, has changed: a generated one
  // that isn't in it is the generator's still, so regenerate may replace its rows
  private changed = new Set<string>();
  // Rows generated per set, and the mock rules they're generated by (see regenerate)
  private mockRows: number;
  mockRules: MockRules;
  // What the generated sets are generated from: the other sets' rows as seeded, before any
  // write (see regenerate)
  private seed = Object.create(null) as Record<string, Row[]>;
  // Per generated set, the fingerprint of what generating it from the seed gave, when its
  // rows were generated: a change to it (the rules, --mock-rows, the generator, a data file)
  // is what regenerates a set, never a write to another one (see regenerate)
  generatedFrom: Record<string, string> = {};

  // mockRows: rows to generate for each entity set without a seed file (0: leave it empty);
  // mockRules: config.json's rules for them (see mock-rules.ts)
  constructor(
    model: Model,
    modelDir: string,
    log: (message: string) => void = console.log,
    {
      mockRows = 0,
      mockRules = {},
      fillColumns = false,
      files: source = disk,
    }: {
      mockRows?: number;
      mockRules?: MockRules;
      // Generates values for a property a data file has no column for
      fillColumns?: boolean;
      files?: ModelFiles;
    } = {},
  ) {
    this.model = model;
    this.mockRows = mockRows;
    this.mockRules = mockRules;
    this.data = {};
    this.generated = [];
    this.generatedLinks = [];
    const dataDir = source.join(modelDir, "data");
    const warn = (message: string) => {
      this.warnings.push(message);
      log(`  ${message}`);
    };
    const missing: Record<string, string[]> = {};
    const files = Object.create(null) as Record<string, string | undefined>;
    for (const es of Object.values(model.entitySets)) {
      const et = model.entityTypes[es.entityType];
      const { file, rows } = loadSeedFile(
        dataDir,
        [es.name, et.fullName, `${et.namespace}-${et.name}`],
        source,
      );
      files[es.name] = file;
      const ignored = et.openType ? [] : ignoredColumns(et, rows as Row[]);
      if (ignored.length)
        warn(
          `${file}: ignored, ${et.name} has no such property: ${ignored.join(", ")}`,
        );
      if (fillColumns && rows.length)
        missing[es.name] = Object.keys(et.properties).filter(
          (name) =>
            !et.keys.includes(name) &&
            !rows.some((row) => own(row, name) !== undefined),
        );
      this.data[es.name] = rows.map((row, i) => {
        try {
          return this.normalize(et, row);
        } catch (e) {
          // Row 1 is the CSV header, so data rows count from 2 there
          throw seedError(
            `${file}: row ${file?.endsWith(".csv") ? i + 2 : i + 1}: ${
              (e as Error).message
            }`,
          );
        }
      });
      // Seed files of a draft entity set hold its active entities (CAP's have no draft columns)
      if (es.draft) this.data[es.name].forEach((row) => asActive(row));
      this.data[es.name].forEach((row) =>
        this.assertKeys(et, row, file || es.name),
      );
      if (file)
        assertUnique(
          this.data[es.name],
          [...new Set([...et.keys, ...(et.parentKeys ?? [])])],
          file,
        );
    }

    if (mockRows > 0) {
      this.generated = Object.keys(files).filter((name) => !files[name]);
      this.seed = structuredClone(this.data);
      Object.assign(this.data, this.generate(this.generated, mockRules));
      for (const name of this.generated)
        this.generatedFrom[name] = fingerprint(this.data[name]);
    }

    if (mockRows > 0) this.fill(missing, mockRules);

    // The link sets, kept like entity sets: a data file's, or generated ones
    for (const set of Object.values(model.linkSets)) {
      const { file, rows } = linkRows(model, dataDir, set, source);
      files[set.name] = file;
      this.data[set.name] = rows;
      if (!file && mockRows > 0) {
        this.data[set.name] = generateLinks(model, this.data, set);
        this.generatedLinks.push(set.name);
      }
    }

    // What no set read, which is then empty or generated: maybe a typo
    for (const file of unreadFiles(dataDir, Object.values(files), source))
      warn(`${file}: ignored, no entity set reads it`);

    for (const [name, file] of Object.entries(files)) {
      const how = file
        ? ` from ${source.basename(file)}`
        : this.generated.includes(name) || this.generatedLinks.includes(name)
          ? " generated (no seed file)"
          : " (no seed file)";
      const what = model.linkSets[name] ? "links" : "rows";
      log(`  ${name}: ${this.data[name].length} ${what}${how}`);
    }
  }

  // Gives the rows of each set values for the properties named, those it would have without a
  // data file. A draft column a row has already stays.
  private fill(missing: Record<string, string[]>, rules: MockRules): void {
    const sets = Object.keys(missing).filter((name) => missing[name].length);
    if (!sets.length) return;
    const all = Object.keys(this.model.entitySets);
    const none = Object.fromEntries(all.map((name) => [name, [] as Row[]]));
    const rows = this.generate(all, rules, none);
    for (const set of sets)
      for (const name of missing[set]) {
        if (
          !rows[set].length ||
          this.data[set].some((row) => row[name] != null)
        )
          continue;
        this.data[set].forEach(
          (row, i) => (row[name] = rows[set][i % rows[set].length][name]),
        );
      }
  }

  // New rows for sets, by rules, built on the other sets' rows as they are now (or data's)
  private generate(
    sets: string[],
    rules: MockRules,
    data: Record<string, Row[]> = this.data,
  ): Record<string, Row[]> {
    const generated = generateData(
      this.model,
      data,
      sets,
      this.mockRows,
      rules,
    );
    return Object.fromEntries(
      sets.map((name) => {
        const es = this.model.entitySets[name];
        const et = this.model.entityTypes[es.entityType];
        let rows = generated[name].map((row) => this.normalize(et, row));
        if (es.draft) {
          rows.forEach((row) => asActive(row, true));
          // A key that is IsActiveEntity alone comes out the same for every row: one row
          const seen = new Set<string>();
          rows = rows.filter((row) => {
            const key = valuesKey(et.keys.map((k) => row[k]));
            return !seen.has(key) && !!seen.add(key);
          });
        }
        return [name, rows];
      }),
    );
  }

  // Whether a saved commit, or a write outside a transaction, has changed setName
  hasChanges(setName: string): boolean {
    return this.changed.has(setName);
  }

  // Counts sets as changed: a saved state's generated sets that a write changed before it was
  // loaded (see open in persistence.ts)
  assumeChanged(setNames: string[]): void {
    for (const name of setNames) this.changed.add(name);
  }

  // Generates again, by new mock rules (see live-rules.ts) or on a loaded state (see
  // persistence.ts), the generated sets whose generation changed (see generatedFrom), and the
  // generated links between them. A set changed by a write is kept, in stale. The rows that
  // point at a regenerated set's keys, untouched, are regenerated with it; when they have
  // writes, or are from a data file, the set is kept instead, in kept with them. Only the sets
  // whose rows come out different are replaced: those are regenerated. Not inside a
  // transaction, which couldn't undo it.
  regenerate(rules: MockRules = this.mockRules): {
    regenerated: string[];
    kept: Record<string, string>;
    stale: string[];
  } {
    if (this.marks.length || this.held)
      throw new Error("rows regenerated inside a transaction");
    const model = this.model;
    // What points at each set: a foreign key's columns, or a link set's end
    const refs = [
      ...foreignKeys(model).map((fk) => ({
        set: fk.principal,
        from: fk.set,
        columns: fk.props,
        keys: fk.principalProps,
      })),
      ...Object.values(model.linkSets).flatMap((ls) =>
        ls.ends.map((end) => ({
          set: end.set,
          from: ls.name,
          columns: end.columns,
          keys: end.keys,
        })),
      ),
    ];
    const values = (rows: readonly Row[], columns: string[]) =>
      rows.map((row) => valuesKey(columns.map((c) => row[c])));
    const linksOf = (sets: string[]) =>
      this.generatedLinks.filter(
        (name) =>
          !this.changed.has(name) &&
          model.linkSets[name].ends.some((end) => sets.includes(end.set)),
      );

    // What generating each set from the seed gives now, and the sets that changes
    const fresh = this.generate(this.generated, rules, this.seed);
    const from = Object.fromEntries(
      this.generated.map((name) => [name, fingerprint(fresh[name])]),
    );
    const due = this.generated.filter(
      (name) => from[name] !== own(this.generatedFrom, name),
    );
    const untouched = (name: string) =>
      this.generated.includes(name) && !this.changed.has(name);

    const kept: Record<string, string> = {};
    let sets = due.filter(untouched);
    let rows = this.generate(sets, rules);
    for (;;) {
      const replaced = [...sets, ...linksOf(sets)];
      // A key gone that a row left as it is points at
      const lost = refs.find(({ set, from, columns, keys }) => {
        if (!sets.includes(set) || replaced.includes(from)) return false;
        const before = new Set(values(this.data[set], keys));
        const now = new Set(values(rows[set], keys));
        return values(this.data[from], columns).some(
          (v) => before.has(v) && !now.has(v),
        );
      });
      if (!lost) break;
      // Rows untouched follow the keys; rows with writes keep the set as it is
      if (untouched(lost.from) && !Object.hasOwn(kept, lost.from))
        sets = [...sets, lost.from];
      else {
        kept[lost.set] = lost.from;
        sets = sets.filter((name) => name !== lost.set);
      }
      rows = this.generate(sets, rules);
    }

    const regenerated = sets.filter(
      (name) => !isEqual(rows[name], this.data[name]),
    );
    for (const name of regenerated) this.data[name] = rows[name];
    for (const name of linksOf(regenerated)) {
      const links = generateLinks(model, this.data, model.linkSets[name]);
      if (isEqual(links, this.data[name])) continue;
      this.data[name] = links;
      regenerated.push(name);
    }
    this.indexes.clear();
    this.keyIndexes.clear();
    this.mockRules = rules;
    this.generatedFrom = from;
    return {
      regenerated,
      kept,
      stale: due.filter((name) => this.changed.has(name)),
    };
  }

  // Converts an incoming object into an entity. Known properties converted to their Edm
  // type, and the hidden keys (see hiddenKey in navigations.ts) kept, unknown keys (and
  // navigation payloads) dropped.
  normalize(entityType: EntityType, input: Record<string, unknown>): Row {
    const row: Row = {};
    for (const p of Object.values(entityType.properties)) {
      row[p.name] = propToInternal(own(input, p.name), p);
    }
    for (const p of Object.values(entityType.hiddenKeys ?? {}))
      row[p.name] = propToInternal(own(input, p.name), p);
    return row;
  }

  assertKeys(entityType: EntityType, row: Row, source: string): void {
    for (const k of entityType.keys) {
      if (row[k] === null || row[k] === undefined || row[k] === "") {
        throw seedError(
          `${source}: row is missing key property ${k}: ${JSON.stringify(row)}`,
        );
      }
    }
  }

  rows(setName: string): readonly Row[] {
    return this.data[setName];
  }

  // Every set's rows
  sets(): Readonly<Record<string, readonly Row[]>> {
    return this.data;
  }

  // Adds an empty set the model doesn't have (draft administrative data). Not inside a
  // transaction: no rollback would remove the set again.
  addSet(setName: string): void {
    if (this.marks.length)
      throw new Error(`set ${setName} added inside a transaction`);
    this.data[setName] ||= [];
  }

  // Replaces the rows of each set state has with its rows: the saved state, at startup (see
  // persistence.ts). A set the store doesn't have is left out, and one state lacks keeps its
  // seeded rows. Not inside a transaction, which couldn't undo it.
  load(state: Record<string, Row[]>): void {
    if (this.marks.length || this.held)
      throw new Error("state loaded inside a transaction");
    for (const [setName, rows] of Object.entries(state))
      if (Object.hasOwn(this.data, setName)) this.data[setName] = [...rows];
    this.indexes.clear();
    this.keyIndexes.clear();
  }

  // The rows of setName whose columns hold values, in the set's order: what
  // rows(setName).filter() would find comparing each as a string, without scanning the set
  // each time. For navigations, which join on the same columns for every row they follow.
  lookup(
    setName: string,
    columns: string[],
    values: PropertyValue[],
  ): readonly Row[] {
    let byColumns = this.indexes.get(setName);
    if (!byColumns) {
      byColumns = new Map();
      this.indexes.set(setName, byColumns);
    }
    const name = JSON.stringify(columns);
    const props = this.columnProperties(setName, columns);
    let index = byColumns.get(name);
    if (!index) {
      index = new Map();
      for (const row of this.data[setName]) {
        const value = valuesKey(
          columns.map((c) => row[c]),
          props,
        );
        const bucket = index.get(value);
        if (bucket) bucket.push(row);
        else index.set(value, [row]);
      }
      byColumns.set(name, index);
    }
    return index.get(valuesKey(values, props)) ?? [];
  }

  // The properties of a set's columns: its entity type's, or a link set's ends' keys
  private columnProperties(
    setName: string,
    columns: string[],
  ): (Property | undefined)[] {
    const es = this.model.entitySets[setName] as EntitySet | undefined;
    if (es) {
      const type = this.model.entityTypes[es.entityType];
      return columns.map(
        (c) => own(type.properties, c) ?? own(type.hiddenKeys, c),
      );
    }
    const ends = this.model.linkSets[setName]?.ends ?? [];
    return columns.map((c) => {
      for (const end of ends) {
        const i = end.columns.indexOf(c);
        if (i === -1) continue;
        const { entityType } = this.model.entitySets[end.set];
        return this.model.entityTypes[entityType].properties[end.keys[i]];
      }
      return undefined;
    });
  }

  // Drops the indexes change may have made wrong: an update's on the columns it set, an
  // insert's or a remove's all of the set's
  private invalidate(change: Change): void {
    this.keyIndexes.delete(change.set);
    const byColumns = this.indexes.get(change.set);
    if (!byColumns) return;
    if (change.op !== "update") {
      this.indexes.delete(change.set);
      return;
    }
    const changed = [...Object.keys(change.before), ...change.absent];
    for (const name of byColumns.keys())
      if ((JSON.parse(name) as string[]).some((c) => changed.includes(c)))
        byColumns.delete(name);
  }

  // key: the type's keys, and a contained entity's parent's keys too (see keyOf in
  // service.ts)
  matchesKey(entityType: EntityType, row: Row, key: Key): boolean {
    const same = (k: string) => {
      const prop = entityType.properties[k];
      return keyText(row[k], prop) === keyText(key[k], prop);
    };
    return (
      entityType.keys.every(same) &&
      (entityType.parentKeys ?? []).every(
        (k) =>
          !Object.hasOwn(key, k) ||
          joinText(row[k], entityType.properties[k]) ===
            joinText(key[k], entityType.properties[k]),
      )
    );
  }

  find(setName: string, entityType: EntityType, key: Key): Row | undefined {
    // A contained entity's key can come without its parent's
    if (entityType.parentKeys?.length)
      return this.data[setName].find((row) =>
        this.matchesKey(entityType, row, key),
      );
    return this.keyIndex(setName, entityType).get(keyName(entityType, key));
  }

  // The rows of an entity set by key, so that a write of many rows doesn't scan the set for
  // each. The first of a key is the one find would come to.
  private keyIndex(setName: string, type: EntityType): Map<string, Row> {
    let index = this.keyIndexes.get(setName);
    if (!index) {
      index = new Map();
      for (const row of this.data[setName]) {
        const name = keyName(type, row);
        if (!index.has(name)) index.set(name, row);
      }
      this.keyIndexes.set(setName, index);
    }
    return index;
  }

  insert(setName: string, row: Row): void {
    this.writable(setName);
    this.data[setName].push(row);
    const type = this.typeOf(setName);
    this.keepingKeyIndex(setName, () =>
      this.record({ op: "insert", set: setName, row }),
    )?.set(type ? keyName(type, row) : "", row);
  }

  private typeOf(setName: string): EntityType | undefined {
    const es = this.model.entitySets[setName] as EntitySet | undefined;
    return es && this.model.entityTypes[es.entityType];
  }

  // Runs what records a change, which drops the set's key index for an undo's sake, and keeps
  // the index for a change that hasn't made it wrong, or that the caller corrects. Rebuilding
  // it for every write would walk the set for each.
  private keepingKeyIndex(
    setName: string,
    record: () => void,
  ): Map<string, Row> | undefined {
    const index = this.keyIndexes.get(setName);
    record();
    if (index) this.keyIndexes.set(setName, index);
    return index;
  }

  // Sets changes on row, a row of setName, in place, and returns it
  update(setName: string, row: Row, changes: Row): Row {
    this.writable(setName);
    const before: Row = {};
    const absent: string[] = [];
    for (const name of Object.keys(changes))
      if (Object.hasOwn(row, name)) before[name] = row[name];
      else absent.push(name);
    const type = this.typeOf(setName);
    const sameKey = type && !type.keys.some((k) => Object.hasOwn(changes, k));
    Object.assign(row, changes);
    const change: Change = { op: "update", set: setName, row, before, absent };
    if (sameKey) this.keepingKeyIndex(setName, () => this.record(change));
    else this.record(change);
    return row;
  }

  remove(setName: string, entityType: EntityType, key: Key): Row | undefined {
    const row = this.find(setName, entityType, key);
    if (row) this.removeRow(setName, row);
    return row;
  }

  // Removes row itself, for the rows a key doesn't find: links, draft administrative data
  removeRow(setName: string, row: Row): void {
    this.writable(setName);
    const index = this.data[setName].indexOf(row);
    if (index === -1) return;
    this.data[setName].splice(index, 1);
    const type = this.typeOf(setName);
    const keys = this.keepingKeyIndex(setName, () =>
      this.record({ op: "remove", set: setName, row, index }),
    );
    const name = type ? keyName(type, row) : "";
    if (keys?.get(name) === row) keys.delete(name);
  }

  // --- Transactions ---
  //
  //   const mark = store.begin();
  //   try { ...; store.commit(mark); } catch (e) { store.rollback(mark); throw e; }
  //
  // Transactions nest: an inner one is a savepoint, which only its own rollback undoes.
  // Outside a transaction changes aren't logged, as there's nothing to undo them for (see
  // transactionsOnly).
  //
  // The outermost commit hands its changes out to be saved, and holds them until settle()
  // says whether they were: kept, or undone. Nothing else may change the store meanwhile.

  // Throws, before anything changes, when setName may not change now
  private writable(setName: string): void {
    if (this.held)
      throw new Error(`${setName} changed while a commit is being saved`);
    if (!this.marks.length && this.transactionsOnly)
      throw new Error(`${setName} changed outside a transaction`);
  }

  private record(change: Change): void {
    this.invalidate(change);
    if (this.marks.length) this.log.push(change);
    else this.changed.add(change.set);
  }

  // Opens a transaction, and returns its mark for commit or rollback
  begin(): number {
    if (this.held)
      throw new Error("transaction begun while a commit is being saved");
    if (!this.marks.length && this.audit)
      this.begun = structuredClone(this.data);
    this.marks.push(this.log.length);
    return this.marks.length - 1;
  }

  // Ends the transaction, keeping its changes. The outermost returns all the changes it
  // made, held until settle(); an inner one undefined: they're the outermost's until it ends.
  commit(mark: number): Change[] | undefined {
    this.end(mark);
    if (this.marks.length) return undefined;
    this.held = true;
    return this.log;
  }

  // Ends the outermost commit's hold: saved keeps its changes, otherwise they're undone
  settle(saved: boolean): void {
    if (!this.held) throw new Error("settle() without a commit to settle");
    const changes = this.log;
    this.log = [];
    this.held = false;
    if (saved) changes.forEach((c) => this.changed.add(c.set));
    if (!saved) {
      undo(this.data, changes);
      changes.forEach((c) => this.invalidate(c));
      if (this.audit) this.check(this.data);
    } else if (this.audit) {
      // Undone on a copy: one structuredClone keeps the rows the log and data share
      const copy = structuredClone({ data: this.data, changes });
      undo(copy.data, copy.changes);
      this.check(copy.data);
    }
  }

  // Ends the transaction, undoing its changes
  rollback(mark: number): void {
    const start = this.end(mark);
    const undone = this.log.splice(start);
    undo(this.data, undone);
    undone.forEach((c) => this.invalidate(c));
    if (!this.marks.length && this.audit) this.check(this.data);
  }

  // Closes the innermost transaction, which must be mark's, and returns where it began
  private end(mark: number): number {
    if (mark !== this.marks.length - 1)
      throw new Error(
        `transaction ${mark} ended while ${this.marks.length - 1} is the innermost`,
      );
    return this.marks.pop()!;
  }

  private check(undone: Record<string, Row[]>): void {
    const begun = this.begun;
    this.begun = undefined;
    if (!isEqual(undone, begun))
      throw new Error(
        "store audit: a row changed without going through the store",
      );
  }
}

export { Store, fingerprint, valuesKey };
export type { Change };

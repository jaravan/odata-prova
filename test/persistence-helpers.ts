// What the persistence tests share: the backends they run against (memory, SQLite, and
// PostgreSQL when POSTGRES_URL names one), and a server on one of them whose writes are checked
// against what it saved.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { start } from "./helpers.ts";
import { MemoryPersistence } from "./memory-persistence.ts";
import { createApp } from "../lib/app.ts";
import { everything } from "../lib/persistence.ts";
import type { Persistence, SetChanges, Shape } from "../lib/persistence.ts";
import { SqlitePersistence } from "../lib/sqlite.ts";
import { PostgresPersistence } from "../lib/postgres.ts";
import type { Model, Row } from "../lib/model.ts";

const FIXTURES = path.join(import.meta.dirname, "fixtures");

type Saving = Persistence & {
  state(): Record<string, Row[]> | Promise<Record<string, Row[]>>;
};

const POSTGRES_URL = process.env.POSTGRES_URL;

// A backend for a test, wrapped to count its commits, and to make every call take delay ms
function counted(p: Saving, delay = 0) {
  const db = {
    commits: 0,
    async load(model: Model) {
      await sleep(delay);
      return p.load(model);
    },
    async commit(changes: SetChanges[]) {
      await sleep(delay);
      await p.commit(changes);
      db.commits++;
    },
    async replace(changes: SetChanges[], shape: Shape) {
      await sleep(delay);
      await p.replace(changes, shape);
      db.commits++;
    },
    close: () => p.close(),
    state: () => p.state(),
  };
  return db;
}

// open(): the backend for one test, reopen() the same saved state for a restart (once the
// first is closed: a SQLite file is locked while open), emptySet() a set in what's saved
const BACKENDS = [
  {
    name: "memory",
    open(delay = 0) {
      const m = new MemoryPersistence();
      return {
        db: counted(m, delay),
        reopen: () => counted(m),
        emptySet: (set: string) => {
          m.saved!.get(set)!.clear();
          return Promise.resolve();
        },
        done: () => {},
      };
    },
  },
  {
    name: "sqlite",
    open(delay = 0) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "persist-"));
      const file = path.join(dir, "state.db");
      return {
        db: counted(new SqlitePersistence(file), delay),
        reopen: () => counted(new SqlitePersistence(file)),
        async emptySet(set: string) {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(file);
          db.prepare("DELETE FROM rows WHERE set_name = ?").run(set);
          db.close();
        },
        done: () => fs.rmSync(dir, { recursive: true, force: true }),
      };
    },
  },
  ...(POSTGRES_URL ? [postgresBackend(POSTGRES_URL)] : []),
];

// Each test a service of its own in the database, so they don't see each other's rows
function postgresBackend(url: string) {
  return {
    name: "postgres",
    open(delay = 0) {
      const service = `test-${randomUUID()}`;
      return {
        db: counted(new PostgresPersistence(url, service), delay),
        reopen: () => counted(new PostgresPersistence(url, service)),
        emptySet: async (set: string) => {
          const { default: pg } = await import("pg");
          const client = new pg.Client({ connectionString: url });
          await client.connect();
          await client.query(
            "DELETE FROM odata_prova_rows WHERE service = $1 AND set_name = $2",
            [service, set],
          );
          await client.end();
        },
        done: () => {},
      };
    },
  };
}
type Backend = (typeof BACKENDS)[number];

// Each set's rows by identity, as persistence keys them
function byKey(model: Model, sets: Readonly<Record<string, readonly Row[]>>) {
  return Object.fromEntries(
    everything(model, sets).map(({ set, written }) => [
      set,
      Object.fromEntries(written.map(({ key, row }) => [key, row])),
    ]),
  );
}

// A server on modelDir with the backend, started; mirrored() asserts that what it saved is
// what the store holds
async function serve(backend: Backend, modelDir: string, delay = 0) {
  const { db, reopen, done } = backend.open(delay);
  const s = await start(modelDir, { persistence: db });
  await s.ready;
  const mirrored = async () =>
    assert.deepEqual(
      byKey(s.model, await db.state()),
      byKey(s.model, s.store.sets()),
    );
  // Sends a request, checks the answer's status, then that the store and what's saved agree
  const step = async (
    expected: number,
    request: Promise<{ status: number; body?: unknown }>,
  ) => {
    const r = await request;
    assert.equal(r.status, expected, JSON.stringify(r.body));
    await mirrored();
    return r;
  };
  // Stops this server, and starts a new app on what it saved: its store holds what this
  // one's did. Returns the new app, closed.
  const restarted = async () => {
    const before = byKey(s.model, s.store.sets());
    await s.close();
    const again = createApp({
      modelDir,
      v4Path: "/v4",
      log: () => {},
      persistence: reopen(),
    });
    await again.ready;
    await again.close();
    assert.deepEqual(byKey(s.model, again.store.sets()), before);
    return again;
  };
  const close = async () => {
    await s.close();
    done();
  };
  return { s, db, mirrored, step, restarted, close };
}

export { FIXTURES, BACKENDS, serve };

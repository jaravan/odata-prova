import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { PO_MODEL, literally } from "./helpers.ts";

// The odata-prova command itself: its flags, and what it says when it can't start
const SERVER = path.join(import.meta.dirname, "..", "server.ts");
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [SERVER, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    // Generous: a CI runner under coverage starts processes slowly
    timeout: 30000,
  });

// Starts it: the port it listens on, what it has printed so far, and a way to stop it
// A test that fails before it stops its server would leave it running, and the run waiting
const running = new Set<ChildProcess>();
after(() => {
  for (const child of running) child.kill();
});

async function started(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [SERVER, ...args], {
    env: { ...process.env, ...env },
  });
  running.add(child);
  child.once("exit", () => running.delete(child));
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`did not start:\n${output}`));
    }, 30000);
    child.stdout.on("data", () => {
      const m = output.match(/listening on port (\d+)/);
      if (!m) return;
      clearTimeout(timer);
      // The service URLs follow the line, in the same tick
      setTimeout(() => resolve(Number(m[1])), 100);
    });
  });
  // stopped(): once it has exited, letting go of what it held (a --persist file)
  const stopped = async () => {
    if (child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  };
  return { port, output: () => output, stop: () => child.kill(), stopped };
}

// Starts it, and resolves with the port it listens on, then stops it
async function listeningPort(args: string[], env: Record<string, string> = {}) {
  const s = await started(args, env);
  s.stop();
  return s.port;
}

describe("the odata-prova command", () => {
  it("--help and --version, -h and -v", () => {
    for (const flag of ["--help", "-h"]) {
      const r = run([flag]);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^Usage: odata-prova \[modelDir\] \[options\]/);
      assert.match(r.stdout, /-p, --port <port>/);
    }
    const { version } = JSON.parse(
      fs.readFileSync(
        path.join(import.meta.dirname, "..", "package.json"),
        "utf8",
      ),
    ) as { version: string };
    for (const flag of ["--version", "-v"])
      assert.equal(run([flag]).stdout.trim(), version);
  });

  it("--port, before or after the model folder, over PORT", async () => {
    // A free port: listen on 0, note it, and let it go again. Another test's process can be
    // given it in between, so a port in use is tried again with another one.
    for (let attempt = 1; ; attempt++) {
      const free = await new Promise<number>((resolve) => {
        const probe = net.createServer().listen(0, () => {
          const { port } = probe.address() as net.AddressInfo;
          probe.close(() => resolve(port));
        });
      });
      try {
        assert.equal(
          await listeningPort([PO_MODEL, "--port", String(free)], {
            PORT: "1",
          }),
          free,
        );
        break;
      } catch (e) {
        if (attempt === 3 || !/is in use/.test(String(e))) throw e;
      }
    }
    assert.equal((await listeningPort(["-p", "0", PO_MODEL])) > 0, true);
  });

  it("a mistake on the command line: a message and the usage, exit 1", () => {
    for (const [args, message] of [
      [["--nope"], /^odata-prova: unknown option --nope\n\nUsage:/],
      [["a", "b"], /one model folder at a time, got a, b/],
      [["--port"], /argument missing/],
    ] as const) {
      const r = run([...args]);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, message, args.join(" "));
    }
    const bad = run([PO_MODEL, "--port", "70000"]);
    assert.equal(bad.status, 1);
    assert.match(
      bad.stderr,
      /bad --port\n--port must be a number from 0 to 65535, got '70000'/,
    );
  });

  it("a handlers file with a mistake: says which, without a stack trace", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-handlers-"));
    fs.cpSync(PO_MODEL, dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "handlers.js"),
      "export default { operations: { Nope() {} } };",
    );
    try {
      const r = run([dir, "--port", "0"]);
      assert.equal(r.status, 1);
      assert.match(
        r.stderr,
        /^odata-prova failed to start: cannot load the operation handlers\n.*handlers\.js: operations\.Nope: the model has no operation of that name\./m,
      );
      assert.doesNotMatch(r.stderr, /\n\s+at /);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("a port in use: says to pick another", async () => {
    const taken = net.createServer();
    await new Promise<void>((resolve) => taken.listen(0, resolve));
    const { port } = taken.address() as net.AddressInfo;
    try {
      const r = run([PO_MODEL, "--port", String(port)]);
      assert.equal(r.status, 1);
      assert.match(
        r.stderr,
        new RegExp(
          `port ${port} is in use: pick another with --port, eg --port 4004 \\(or PORT=4004\\)`,
        ),
      );
    } finally {
      taken.close();
    }
  });

  it("every setting has an option, which wins over its environment variable", async () => {
    // A copy of the model without its data files, so mock rows fill it
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-"));
    fs.copyFileSync(
      path.join(PO_MODEL, "metadata.xml"),
      path.join(dir, "metadata.xml"),
    );
    const s = await started(
      [
        dir,
        "--port=0",
        "--service-name",
        "Orders",
        "--v2-path",
        "",
        "--mock-rows",
        "3",
        "--page-size",
        "2",
        "--etags",
        "strict",
        "--joins",
        "strict",
      ],
      { MOCK_ROWS: "9", PAGE_SIZE: "9", V4_PATH: "/ignored" },
    );
    try {
      const base = `http://127.0.0.1:${s.port}`;
      // --v4-path wasn't given, so V4_PATH is taken; --v2-path "" switches V2 off
      assert.match(s.output(), /V4: http:\/\/localhost:\d+\/ignored\//);
      assert.doesNotMatch(s.output(), /V2:/);
      const first = await (
        await fetch(`${base}/ignored/PurchaseOrderSet`)
      ).json();
      assert.equal(first.value.length, 2); // --page-size 2
      assert.ok(first["@odata.nextLink"]);
      const all = await (
        await fetch(`${base}/ignored/PurchaseOrderSet/$count`)
      ).text();
      assert.equal(all, "3"); // --mock-rows 3
      assert.equal(
        (await fetch(`${base}/odata/v2/Orders/PurchaseOrderSet`)).status,
        404,
      );
    } finally {
      s.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // --service-name names the default paths
    const named = await started([
      PO_MODEL,
      "--port",
      "0",
      "--service-name",
      "Orders",
    ]);
    named.stop();
    assert.match(
      named.output(),
      /V2: http:\/\/localhost:\d+\/odata\/v2\/Orders\//,
    );
  });

  it("a bad value is named as it was given: the option or the variable", () => {
    for (const [args, env, message] of [
      [
        ["--mock-rows", "abc"],
        {},
        /bad --mock-rows\n--mock-rows must be a whole number, got 'abc'/,
      ],
      [
        [],
        { MOCK_ROWS: "-1" },
        /bad MOCK_ROWS\nMOCK_ROWS must be a whole number, got '-1'/,
      ],
      [["--page-size", "1.5"], {}, /--page-size must be a whole number/],
      [
        ["--etags", "nope"],
        {},
        /--etags must be one of lenient, strict, off, got 'nope'/,
      ],
      [
        ["--joins", "nope"],
        { JOINS: "guess" },
        /--joins must be one of guess, strict/,
      ],
      [["--port=-1"], {}, /bad --port\n--port must be a number/],
    ] as const) {
      const r = run([PO_MODEL, ...args], env);
      assert.equal(r.status, 1, args.join(" "));
      assert.match(r.stderr, message, args.join(" "));
    }
  });
});

describe("odata-prova --persist", () => {
  let dir: string;
  let file: string;
  const order = (port: number) =>
    `http://127.0.0.1:${port}/odata/v4/PurchaseOrderSrv/PurchaseOrderSet('4500000001')`;
  const status = async (port: number) =>
    ((await (await fetch(order(port))).json()) as { Status: string }).Status;
  const patch = (port: number, Status: string) =>
    fetch(order(port), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ Status }),
    });
  const model = () => path.join(dir, "PurchaseOrderSrv");
  // A copy of the model, named for its paths, and a file next to it
  const setUp = () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-persist-"));
    fs.cpSync(PO_MODEL, model(), { recursive: true });
    file = path.join(dir, "state.db");
  };
  const tearDown = () => fs.rmSync(dir, { recursive: true, force: true });

  it("keeps a write across a restart, in the file, and says where the state comes from", async () => {
    setUp();
    try {
      const first = await started([model(), "--port=0", "--persist", file]);
      assert.match(
        first.output(),
        new RegExp(
          `Saved state: none in ${literally(file)} yet, the rows above saved as the first`,
        ),
      );
      assert.equal((await patch(first.port, "Kept")).status, 204);
      await first.stopped();
      assert.ok(fs.existsSync(file));

      const second = await started([model(), "--port=0", "--persist", file]);
      try {
        assert.match(
          second.output(),
          new RegExp(
            `Saved state: loaded from ${literally(file)} \\(the rows above are not used\\)`,
          ),
        );
        assert.equal(await status(second.port), "Kept");
      } finally {
        await second.stopped();
      }
    } finally {
      tearDown();
    }
  });

  it("PERSIST and PERSIST_RESET: a reset starts over from the seed data", async () => {
    setUp();
    try {
      const first = await started([model(), "--port=0"], { PERSIST: file });
      const seeded = await status(first.port);
      await patch(first.port, "Changed");
      await first.stopped();

      const reset = await started([model(), "--port=0"], {
        PERSIST: file,
        PERSIST_RESET: "1",
      });
      try {
        assert.match(
          reset.output(),
          new RegExp(
            `Saved state: reset in ${literally(file)}, the rows above saved over it`,
          ),
        );
        assert.equal(await status(reset.port), seeded);
      } finally {
        await reset.stopped();
      }
      // The reset state is what's saved now
      const after = await started([model(), "--port=0", "--persist", file]);
      try {
        assert.equal(await status(after.port), seeded);
      } finally {
        await after.stopped();
      }
    } finally {
      tearDown();
    }
  });

  it("one server per file: a second one is refused while the first runs", async () => {
    setUp();
    try {
      const first = await started([model(), "--port=0", "--persist", file]);
      try {
        const second = run([model(), "--port=0", "--persist", file]);
        assert.equal(second.status, 1);
        assert.match(
          second.stderr,
          /cannot load the saved state\n.*is in use by another process: one server per file/,
        );
      } finally {
        await first.stopped();
      }
    } finally {
      tearDown();
    }
  });

  it("--persist with no value keeps the data in memory: last, before another option, or empty", async () => {
    for (const args of [
      [PO_MODEL, "--port=0", "--persist"],
      [PO_MODEL, "--persist", "--port=0"],
      [PO_MODEL, "--port=0", "--persist="],
    ]) {
      const s = await started(args);
      await s.stopped();
      assert.doesNotMatch(s.output(), /Saved state/, args.join(" "));
    }
  });

  it("a folder for the file, or a reset without one, is refused", () => {
    // --persist ./MySrv would take the model folder for the file
    const folder = run(["--persist", PO_MODEL, "--port=0"]);
    assert.equal(folder.status, 1);
    assert.match(
      folder.stderr,
      /bad --persist\n--persist is a folder, '.*PurchaseOrderSrv': give the file to keep the data in, e.g. --persist .\/MySrv.db \(no value: in memory only\)/,
    );
    const reset = run([PO_MODEL, "--persist-reset"]);
    assert.equal(reset.status, 1);
    assert.match(
      reset.stderr,
      /--persist-reset needs --persist <file\|url> \(or PERSIST\)/,
    );
    const help = run(["--help"]);
    assert.match(help.stdout, /--persist <file|url>/);
    assert.match(help.stdout, /--persist-reset/);
  });
});

describe("odata-prova --write-data", () => {
  it("writes the generated rows to data/, and exits instead of serving", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-data-"));
    try {
      fs.copyFileSync(
        path.join(PO_MODEL, "metadata.xml"),
        path.join(dir, "metadata.xml"),
      );
      const r = run([dir, "--write-data", "--mock-rows", "3"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /wrote data[\\/]PurchaseOrderSet\.csv \(3 rows\)/);
      assert.doesNotMatch(r.stdout, /listening/);
      assert.equal(
        fs
          .readFileSync(path.join(dir, "data", "PurchaseOrderSet.csv"), "utf8")
          .trim()
          .split("\n").length,
        4, // the header, and 3 rows
      );
      // Again: every set has its file now, which it keeps
      assert.match(run([dir, "--write-data"]).stdout, /nothing to write/);

      const none = run([dir, "--write-data", "--mock-rows", "0"]);
      assert.equal(none.status, 1);
      assert.match(
        none.stderr,
        /--mock-rows is 0: --write-data would write nothing/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

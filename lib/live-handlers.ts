// Live handlers: the server watches the model folder's handlers.js (or handlers.mjs), and when
// it changes, imports it again and runs the new handlers from the next request on. The data
// stays as it is: only the code changes.
//
//   handlers.js changed: 2 operations (ApprovePurchaseOrder, GetStatusText)
//
// A mistake is logged, and the handlers stay as they were: a typo never stops a running
// server. With persistence too, as handlers change no data.
//
// Node can't unload a module: each reload keeps the old one in memory, which is fine while
// developing. A file the handlers file imports isn't read again: only the handlers file is.

import fs from "node:fs";
import path from "node:path";
import { HANDLER_FILES, loadHandlers, type Handlers } from "./handlers.ts";
import type { Model } from "./model.ts";
import type { Queue } from "./queue.ts";

// How long after the last change to the file it's read: an editor's save can be several writes
const SETTLE = 100;

function liveHandlers({
  modelDir,
  model,
  handlers,
  queue,
  log,
}: {
  modelDir: string;
  model: Model;
  // The object the services share: its contents are replaced
  handlers: Handlers;
  queue: Queue;
  log: (message: string) => void;
}): { reload: () => Promise<void>; close: () => void } {
  const files = HANDLER_FILES.map((name) => path.join(modelDir, name));
  // The files' modification times and sizes, as last read: what tells a change
  const stamps = () =>
    files
      .map((f) => {
        const st = fs.statSync(f, { throwIfNoEntry: false });
        return st ? `${st.mtimeMs}:${st.size}` : "-";
      })
      .join("|");
  let read = stamps();
  let timer: NodeJS.Timeout | undefined;

  async function reload(): Promise<void> {
    read = stamps();
    const name = files.find((f) => fs.existsSync(f));
    let next: Handlers;
    const lines: string[] = [];
    try {
      next = await loadHandlers(modelDir, model, (line) =>
        lines.push(line.trim()),
      );
    } catch (e) {
      log(
        `${(e as Error).message}\n  The handlers are as they were: fix it and save again`,
      );
      return;
    }
    // Between two requests: a $batch runs all its parts with the same handlers
    try {
      await queue.run(() => {
        for (const key of Object.keys(handlers)) delete handlers[key];
        Object.assign(handlers, next);
      }, false);
    } catch (e) {
      log(
        `The handlers changed, but couldn't be replaced: ${(e as Error).message}. Save again`,
      );
      return;
    }
    log(
      name
        ? `${path.basename(name)} changed: ${lines.join(" ").replace(/^\S+: /, "")}`
        : `${HANDLER_FILES.join(" and ")} removed: the operations answer without handlers`,
    );
  }

  // The folder is watched, not the file: an editor that saves by writing a new file and
  // renaming it over the old one would end a watch on the file, and a file written after the
  // start is seen too
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(modelDir, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (stamps() !== read) void reload();
      }, SETTLE);
    });
    watcher.on("error", () => (watcher = undefined));
  } catch {
    // A folder that can't be watched: the handlers stay as loaded
  }
  return {
    reload,
    close() {
      clearTimeout(timer);
      watcher?.close();
    },
  };
}

export { liveHandlers };

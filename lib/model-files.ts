// Where a model's files are read from: a folder on disk, or files held in memory, for a browser
// or a test (see core.ts). Nothing here imports a Node module, so that a bundler for the browser
// has none to replace.

export interface ModelFiles {
  exists(file: string): boolean;
  // Throws an error with code ENOENT when there's no such file
  read(file: string): Uint8Array;
  // The names of a folder's files, none when there's no such folder. links: false leaves
  // symbolic links out
  list(folder: string, links?: boolean): string[];
  // The same for two names of one file: a filesystem may not tell Rows.json from rows.json
  id(file: string): string | undefined;
  // Imports a JavaScript module. again: how many were imported before
  load(file: string, again: number): Promise<unknown>;
  join(...parts: string[]): string;
  basename(file: string): string;
  // A path another file names, relative to that file
  beside(file: string, relative: string): string;
}

// A Node module without an import of it, which a browser build would trip over
export function builtin<K extends keyof BuiltinModules>(
  name: K,
): BuiltinModules[K] | undefined {
  return globalThis.process?.getBuiltinModule?.(name);
}
interface BuiltinModules {
  "node:fs": typeof import("node:fs");
  "node:path": typeof import("node:path");
  "node:url": typeof import("node:url");
  "node:crypto": typeof import("node:crypto");
}

function node<K extends keyof BuiltinModules>(name: K): BuiltinModules[K] {
  const found = builtin(name);
  if (!found)
    throw new Error("Files on disk need Node: pass the model's files instead");
  return found;
}

export const disk: ModelFiles = {
  exists: (file) => node("node:fs").existsSync(file),
  read: (file) => node("node:fs").readFileSync(file),
  list(folder, links = true) {
    const fs = node("node:fs");
    if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory())
      return [];
    return fs
      .readdirSync(folder, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() ||
          // A link to nothing is an editor's lock on a file, .#Rows.json
          (links &&
            entry.isSymbolicLink() &&
            fs
              .statSync(node("node:path").join(folder, entry.name), {
                throwIfNoEntry: false,
              })
              ?.isFile()),
      )
      .map((entry) => entry.name);
  },
  id(file) {
    const stat = node("node:fs").statSync(file, { throwIfNoEntry: false });
    return stat && `${stat.dev}:${stat.ino}`;
  },
  // A reload imports it under a new URL, as Node keeps a module under its URL for good
  load: (file, again) =>
    import(
      `${node("node:url").pathToFileURL(file).href}${again ? `?reload=${again + 1}` : ""}`
    ),
  join: (...parts) => node("node:path").join(...parts),
  basename: (file) => node("node:path").basename(file),
  beside: (file, relative) => {
    const path = node("node:path");
    return path.resolve(path.dirname(file), relative);
  },
};

// "a//b/./c/../d" is "a/b/d"
function clean(file: string): string {
  const out: string[] = [];
  for (const part of file.split("/"))
    if (part === ".." && out.length && out.at(-1) !== "..") out.pop();
    else if (part && part !== ".") out.push(part);
  return out.join("/");
}

// Files by their path, such as "MySrv/metadata.xml"
export function inMemory(
  given: Readonly<Record<string, string | Uint8Array>>,
): ModelFiles {
  const files = new Map(
    Object.entries(given).map(([file, content]) => [clean(file), content]),
  );
  const bytes = (content: string | Uint8Array) =>
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  const read = (file: string) => {
    const content = files.get(clean(file));
    if (content === undefined)
      throw Object.assign(new Error(`no such file: ${file}`), {
        code: "ENOENT",
      });
    return bytes(content);
  };
  return {
    exists: (file) => files.has(clean(file)),
    read,
    list(folder) {
      const inside = clean(folder) && `${clean(folder)}/`;
      return [...files.keys()]
        .filter((file) => file.startsWith(inside))
        .map((file) => file.slice(inside.length))
        .filter((name) => !name.includes("/"));
    },
    id: (file) => (files.has(clean(file)) ? clean(file) : undefined),
    // It can't import other files. The number makes it a module of its own each time
    load: (file, again) =>
      import(
        /* webpackIgnore: true */ /* @vite-ignore */
        `data:text/javascript;charset=utf-8,${encodeURIComponent(`${text(read(file))}\n// ${again}`)}`
      ),
    join: (...parts) => clean(parts.join("/")),
    basename: (file) => file.split("/").at(-1)!,
    beside: (file, relative) =>
      clean(`${file.split("/").slice(0, -1).join("/")}/${relative}`),
  };
}

// UTF-8, its byte order mark kept, as Node's toString("utf8") does
export const text = (bytes: Uint8Array): string =>
  new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

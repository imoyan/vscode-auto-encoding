import { mkdtemp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext } from "node:test";
import { Emitter } from "./events.js";

interface FileResource {
  readonly fsPath: string;
}

export async function workspaceFixture(
  t: TestContext,
  files: Record<string, string | Uint8Array>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "auto-encoding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }

  const events = new Map<string, Emitter>();
  const on = (name: string) => {
    const emitter = new Emitter();
    events.set(name, emitter);
    return emitter.event;
  };
  function fire(name: string, value?: unknown) {
    const emitter = events.get(name);
    if (!emitter) throw new Error(`No event registered for ${name}`);
    emitter.fire(value);
  }

  const services = {
    fs: {
      stat: async (uri: FileResource) => {
        const s = await stat(uri.fsPath);
        return { type: s.isDirectory() ? 2 : 1, size: s.size };
      },
      createDirectory: async (uri: FileResource) => {
        await mkdir(uri.fsPath, { recursive: true });
      },
      writeFile: async (uri: FileResource, bytes: Uint8Array) => {
        await writeFile(uri.fsPath, bytes);
      },
      readFile: async (uri: FileResource) => new Uint8Array(await readFile(uri.fsPath)),
      rename: async (from: FileResource, to: FileResource) => {
        await rename(from.fsPath, to.fsPath);
      },
      delete: async (uri: FileResource, options?: { recursive?: boolean }) => {
        await rm(uri.fsPath, { recursive: options?.recursive ?? false });
      },
      readDirectory: async (uri: FileResource) =>
        (await readdir(uri.fsPath, { withFileTypes: true })).map((entry) => [
          entry.name,
          entry.isDirectory() ? 2 : 1,
        ]),
    },
    createFileSystemWatcher: () => ({
      dispose() {},
      onDidChange: on("fileChange"),
      onDidCreate: on("fileCreate"),
      onDidDelete: on("fileDelete"),
    }),
    onDidChangeTextDocument: on("edit"),
    onDidOpenTextDocument: on("open"),
    onDidCloseTextDocument: on("close"),
    onWillSaveTextDocument: on("willSave"),
    onDidSaveTextDocument: on("save"),
    onDidChangeConfiguration: on("configuration"),
    onDidChangeWorkspaceFolders: on("folders"),
  };

  return { root, events, on, fire, services };
}

export type WorkspaceFixture = Awaited<ReturnType<typeof workspaceFixture>>;

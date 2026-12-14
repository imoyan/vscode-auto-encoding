import * as fs from "node:fs/promises";
import { mkdtemp, mkdir, rm, stat, writeFile, readFile, rename, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { type TestContext } from "node:test";
import { bundleExtension, loadExtension } from "./extensionRuntime.js";
import { minimatch } from "minimatch";
import { Emitter, Cancellation } from "./events.js";

type Runtime = typeof import("../../src/extension.js") &
  typeof import("../../src/editorEncoding.js") &
  typeof import("../../src/conversionSelection.js") &
  typeof import("../../src/conversion.js");

const bundle = bundleExtension(`
  export { activate } from "./src/extension.ts";
  export { inspectActiveFile } from "./src/editorEncoding.ts";
  export { selectConversion } from "./src/conversionSelection.ts";
  export { ConversionManager } from "./src/conversion.ts";
`);

export class Uri {
  public scheme = "file";
  public path: string;
  public constructor(public fsPath: string) {
    this.path = fsPath;
  }
  public static file(value: string): Uri {
    return new Uri(value);
  }
  public static joinPath(base: Uri, ...parts: string[]): Uri {
    return new Uri(path.join(base.fsPath, ...parts));
  }
  public static parse(value: string): Uri {
    return new Uri(fileURLToPath(value));
  }
  public with(changes: { path?: string }): Uri {
    return new Uri(changes.path ?? this.fsPath);
  }
  public toString(): string {
    return pathToFileURL(this.fsPath).href;
  }
}

export async function harness(t: TestContext, input: Record<string, string | Uint8Array>) {
  const root = await mkdtemp(path.join(tmpdir(), "encoding-usability-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, data] of Object.entries(input)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), data);
  }
  const events = new Map<string, Emitter>();
  const on = (name: string) => {
    const emitter = new Emitter();
    events.set(name, emitter);
    return emitter.event;
  };
  const folder = { uri: Uri.file(root), name: "workspace", index: 0 };
  const config = new Map<string, unknown>();
  const inheritedConfig = new Map<string, unknown>();
  const configReads = new Map<string, number>();
  const configFailures: string[] = [];
  const state = new Map<string, unknown>();
  const globalStateMap = new Map<string, unknown>();
  let syncedKeys: readonly string[] | undefined;
  let beforeStateUpdate: ((key: string, value: unknown) => void) | undefined;
  const unreadableDirectories = new Set<string>();
  const messages: string[] = [];
  const picks: unknown[] = [];
  const confirmations: string[] = [];
  const information: (string | Promise<string | undefined>)[] = [];
  const shownPicks: { items: Record<string, unknown>[]; title?: string; placeHolder?: string }[] = [];
  const searchPatterns: string[] = [];
  let decorationChanges = 0;
  const commands = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  let decorations: import("../../src/ruleDecorations.js").EncodingDecorationProvider | undefined;
  let duringDecode: (() => void) | undefined;
  let progressCancellation: Cancellation | undefined;
  const disposable = { dispose() {} };
  const workspace = {
    workspaceFile: Uri.file(path.join(root, "test.code-workspace")) as Uri | undefined,
    workspaceFolders: [folder],
    textDocuments: [] as unknown[],
    asRelativePath: (uri: Uri) => path.relative(root, uri.fsPath),
    getWorkspaceFolder: (uri: Uri) =>
      workspace.workspaceFolders
        .filter(
          (candidate) =>
            uri.fsPath === candidate.uri.fsPath ||
            uri.fsPath.startsWith(candidate.uri.fsPath + path.sep),
        )
        .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0],
    getConfiguration: () => ({
      inspect: (key: string) => ({
        workspaceFolderValue: workspace.workspaceFile ? config.get(key) : undefined,
        workspaceValue: workspace.workspaceFile ? inheritedConfig.get(key) : config.get(key),
      }),
      get: (key: string, fallback?: unknown) => {
        configReads.set(key, (configReads.get(key) ?? 0) + 1);
        return config.get(key) ?? inheritedConfig.get(key) ?? fallback;
      },
      update: async (key: string, value: unknown) => {
        if (configFailures[0] === key) {
          configFailures.shift();
          throw new Error("設定保存失敗");
        }
        if (value === undefined) config.delete(key);
        else config.set(key, value);
        events.get("configuration")?.fire({ affectsConfiguration: () => true });
      },
    }),
    findFiles: async (
      pattern: { pattern: string; base?: Uri | { uri: Uri } },
      exclude: string,
      limit: number,
    ) => {
      searchPatterns.push(pattern.pattern);
      return Object.keys(input)
        .filter((name) => {
          const base = pattern.base && ("uri" in pattern.base ? pattern.base.uri : pattern.base);
          return !base || path.join(root, name).startsWith(base.fsPath + path.sep);
        })
        .filter(
          (name) =>
            minimatch(name, pattern.pattern, { dot: true }) &&
            !minimatch(name, exclude, { dot: true }),
        )
        .slice(0, limit)
        .map((name) => Uri.file(path.join(root, name)));
    },
    fs: {
      stat: async (uri: Uri) => {
        const s = await stat(uri.fsPath);
        return { type: s.isDirectory() ? 2 : 1, size: s.size };
      },
      createDirectory: async (uri: Uri) => {
        await mkdir(uri.fsPath, { recursive: true });
      },
      writeFile: async (uri: Uri, bytes: Uint8Array) => {
        await writeFile(uri.fsPath, bytes);
      },
      readFile: async (uri: Uri) => new Uint8Array(await readFile(uri.fsPath)),
      rename: async (from: Uri, to: Uri) => {
        await rename(from.fsPath, to.fsPath);
      },
      delete: async (uri: Uri, options?: { recursive?: boolean }) => {
        await rm(uri.fsPath, { recursive: options?.recursive ?? false });
      },
      readDirectory: async (uri: Uri) =>
        (await readdir(uri.fsPath, { withFileTypes: true })).map((entry) => [
          entry.name,
          entry.isDirectory() ? 2 : 1,
        ]),
    },
    decode: async (bytes: Uint8Array, options: { encoding: string }) => {
      duringDecode?.();
      if (options.encoding !== "utf8" && options.encoding !== "utf8bom") {
        throw new Error("unsupported fixture encoding");
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    },
    encode: async (text: string, options: { encoding: string }) => {
      if (options.encoding === "utf8bom") {
        return new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
      }
      if (options.encoding !== "utf8") throw new Error("unsupported fixture encoding");
      return new TextEncoder().encode(text);
    },
    createFileSystemWatcher: () => ({
      ...disposable,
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
  const window = {
    activeTextEditor: undefined as { document: unknown } | undefined,
    onDidChangeActiveTextEditor: on("active"),
    createStatusBarItem: () => ({ ...disposable, hide() {}, show() {} }),
    registerFileDecorationProvider: (value: typeof decorations) => {
      decorations = value;
      return disposable;
    },
    showInformationMessage: async (message: string) => {
      messages.push(message);
      return information.shift();
    },
    showWarningMessage: async (message: string) => {
      messages.push(message);
      return confirmations.shift();
    },
    showQuickPick: async (
      items: Record<string, unknown>[],
      options: { title?: string; placeHolder?: string },
    ) => {
      shownPicks.push({ items, title: options.title, placeHolder: options.placeHolder });
      const pick = picks.shift();
      return typeof pick === "function" ? pick(items) : pick;
    },
    showErrorMessage: async (message: string) => {
      messages.push(message);
    },
    withProgress: async (
      _options: unknown,
      action: (progress: unknown, token: unknown) => Promise<unknown>,
    ) => {
      progressCancellation = new Cancellation();
      return action({ report() {} }, progressCancellation.token);
    },
  };
  const vscode = {
    ViewColumn: { Active: -1 },
    workspace,
    window,
    Uri,
    EventEmitter: Emitter,
    CancellationTokenSource: Cancellation,
    RelativePattern: class {
      constructor(
        public base: unknown,
        public pattern: string,
      ) {}
    },
    ThemeIcon: class {},
    ThemeColor: class {},
    MarkdownString: class {},
    StatusBarAlignment: { Right: 2 },
    ProgressLocation: { Notification: 15 },
    FileType: { File: 1, Directory: 2 },
    ConfigurationTarget: { Workspace: 2, WorkspaceFolder: 3 },
    extensions: { getExtension: () => undefined },
    languages: { createDiagnosticCollection: () => ({ ...disposable, set() {}, delete() {} }) },
    commands: {
      registerCommand: (name: string, action: (...args: unknown[]) => Promise<unknown>) => {
        commands.set(name, action);
        return disposable;
      },
      executeCommand: async (name: string, ...args: unknown[]) => {
        if (
          name === "setContext" ||
          name === "vscode.open" ||
          name === "vscode.diff" ||
          name === "revealInExplorer" ||
          name === "workbench.action.openSettings"
        ) {
          return undefined;
        }
        return commands.get(name)?.(...args);
      },
    },
  };
  const runtime = loadExtension(await bundle, vscode, {
    globals: { setTimeout, clearTimeout, URL },
    fileSystem: {
      ...fs,
      opendir: async (directory: string, options?: Parameters<typeof fs.opendir>[1]) => {
        if (unreadableDirectories.has(path.relative(root, directory))) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return fs.opendir(directory, options);
      },
    },
  }) as Runtime;
  const memento = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => {
      beforeStateUpdate?.(key, value);
      state.set(key, value);
    },
  };
  const globalMemento = {
    keys: () => [...globalStateMap.keys()],
    get: (key: string) => globalStateMap.get(key),
    update: async (key: string, value: unknown) => {
      beforeStateUpdate?.(key, value);
      if (value === undefined) globalStateMap.delete(key);
      else globalStateMap.set(key, value);
    },
    setKeysForSync: (keys: readonly string[]) => {
      syncedKeys = keys;
    },
  };
  const subscriptions: Array<{ dispose(): void }> = [];
  const context = {
    workspaceState: memento,
    globalState: globalMemento,
    subscriptions,
    extensionPath: process.cwd(),
    globalStorageUri: Uri.file(path.join(root, "storage")),
  } as unknown as import("vscode").ExtensionContext;
  runtime.activate(context);
  subscriptions.push(
    decorations!.onDidChangeFileDecorations(() => {
      decorationChanges++;
    }),
  );
  t.after(() => subscriptions.forEach((item) => item.dispose()));
  return {
    config,
    configFailures,
    state,
    globalState: globalStateMap,
    getSyncedKeys: () => syncedKeys,
    unreadableDirectories,
    messages,
    window,
    workspace,
    runtime,
    picks,
    confirmations,
    information,
    shownPicks,
    searchPatterns,
    configReads,
    inheritedConfig,
    configurationChanged: () =>
      events.get("configuration")!.fire({ affectsConfiguration: () => true }),
    foldersChanged: () => events.get("folders")!.fire(),
    changes: () => ({ decorations: decorationChanges }),
    command: (name: string, ...args: unknown[]) => commands.get(`autoEncoding.${name}`)!(...args),
    fileSelection: (name: string, rule?: string) =>
      runtime.selectConversion(
        context,
        () => rule,
        () => workspace.getConfiguration() as unknown as import("vscode").WorkspaceConfiguration,
        Uri.file(path.join(root, name)) as import("vscode").Uri,
        undefined,
        "file",
      ),
    selection: () =>
      runtime.selectConversion(
        context,
        () => undefined,
        () => workspace.getConfiguration() as unknown as import("vscode").WorkspaceConfiguration,
        folder.uri as import("vscode").Uri,
      ),
    uri: (name: string) => Uri.file(path.join(root, name)),
    save: async (name: string, text: string) => {
      const document = {
        uri: Uri.file(path.join(root, name)),
        fileName: name,
        encoding: "utf8",
        version: 1,
        isDirty: false,
        getText: () => text,
        lineCount: 1,
        lineAt: () => ({ range: { end: text.length } }),
        offsetAt: (position: number) => position,
      };
      events.get("willSave")!.fire({ document });
      await writeFile(document.uri.fsPath, text);
      events.get("save")!.fire(document);
    },
    edit: (name: string, text: string) => {
      const document = {
        uri: Uri.file(path.join(root, name)),
        fileName: name,
        encoding: "utf8",
        isDirty: true,
        getText: () => text,
      };
      workspace.textDocuments = [document];
      window.activeTextEditor = { document };
      events.get("edit")!.fire({ document, contentChanges: [{ text }] });
    },
    badge: (name: string) => {
      const decoration = decorations!.provideFileDecoration(
        Uri.file(path.join(root, name)) as import("vscode").Uri,
      );
      return decoration && "badge" in decoration ? decoration : undefined;
    },
    folderBadge: (name: string) =>
      decorations!.provideFileDecoration(Uri.file(path.join(root, name)) as import("vscode").Uri),
    cancelProgress: () => progressCancellation!.cancel(),
    duringDecode: (action: () => void) => {
      duringDecode = action;
    },
    beforeStateUpdate: (action: (key: string, value: unknown) => void) => {
      beforeStateUpdate = action;
    },
  };
}

export const LAST = "autoEncoding.lastConversionBackup";

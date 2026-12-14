import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { workspaceFixture, type WorkspaceFixture } from "./workspaceFixture.js";
import path from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { type TestContext } from "node:test";
import { bundleExtension, loadExtension } from "./extensionRuntime.js";
import { Emitter, Cancellation } from "./events.js";
import {
  Uri,
  TabInputTextDiff,
  Diagnostic,
  type MockDoc,
  languageIdForPath,
} from "./editorDocuments.js";
import { testDecode, testEncode } from "./editorCodec.js";

type Runtime = Pick<typeof import("../../src/editorEncodingBytes.js"), "decodeCandidates"> &
  typeof import("../../src/extension.js") & typeof import("../../src/editorEncoding.js");

const bundle = bundleExtension(`
  export { decodeCandidates } from "./src/editorEncodingBytes.ts";
  export { activate } from "./src/extension.ts";
  export { inspectActiveFile, currentFileInspection, isManualEncodingOverride } from "./src/editorEncoding.ts";
`);

function editorWorkspace(
  { root, fire, services }: WorkspaceFixture,
  files: Record<string, Uint8Array>,
) {
  const folder = { uri: Uri.file(root), name: "workspace", index: 0 };
  const config = new Map<string, unknown>();
  const filesConfig = new Map<string, unknown>();
  const filesLanguageConfig = new Map<string, Record<string, unknown>>();
  const reopenedCalls: { uri: Uri; encoding: string }[] = [];
  const documents: MockDoc[] = [];
  const makeDoc = (name: string, encoding = "utf8", initialText?: string, uriOverride?: Uri): MockDoc => {
    const uri = uriOverride ?? Uri.file(path.join(root, name));
    const currentText =
      initialText ??
      (uri.scheme === "file"
        ? (() => {
            try {
              return testDecode(files[name] ?? new Uint8Array(), encoding);
            } catch {
              return "\uFFFD\n";
            }
          })()
        : "");
    const doc: MockDoc = {
      uri,
      fileName: uri.fsPath,
      languageId: languageIdForPath(uri.fsPath),
      encoding,
      version: 1,
      isDirty: false,
      isClosed: false,
      lineCount: 1,
      getText: () => currentText,
      lineAt: () => ({ range: { end: currentText.length } }),
      offsetAt: (position: number) => position,
    };
    const existingIndex = documents.findIndex((entry) => entry.uri.toString() === uri.toString());
    if (existingIndex >= 0) documents[existingIndex] = doc;
    else documents.push(doc);
    return doc;
  };

  let decodeOverride: ((bytes: Uint8Array, opts: { encoding: string }, fallback: (bytes: Uint8Array, opts: { encoding: string }) => Promise<string>) => Promise<string>) | undefined;
  let openDocumentOverride: ((uri: Uri, opts: { encoding?: string } | undefined, fallback: (uri: Uri, opts?: { encoding?: string }) => Promise<MockDoc>) => Promise<MockDoc>) | undefined;

  const workspace = {
    workspaceFolders: [folder],
    textDocuments: documents,
    getWorkspaceFolder: (uri: Uri) =>
      uri.scheme === "file" && (uri.fsPath === folder.uri.fsPath || uri.fsPath.startsWith(folder.uri.fsPath + path.sep)) &&
      workspace.workspaceFolders.some((entry) => entry.uri.toString() === folder.uri.toString())
        ? folder
        : undefined,
    getConfiguration: (section: string, scope?: unknown) => ({
      get: (key: string, fallback?: unknown) => {
        if (section === "files") {
          const langId =
            scope && typeof scope === "object" && "languageId" in scope
              ? (scope as { languageId?: unknown }).languageId
              : undefined;
          if (typeof langId === "string") {
            const langMap = filesLanguageConfig.get(langId);
            if (langMap && key in langMap) return langMap[key];
          }
          return filesConfig.get(key) ?? fallback;
        }
        return config.get(key) ?? fallback;
      },
      inspect: (key: string) => ({ workspaceFolderValue: config.get(key) }),
    }),
    decode: async (bytes: Uint8Array, opts: { encoding: string }) =>
      decodeOverride ? decodeOverride(bytes, opts, async (b, o) => testDecode(b, o.encoding)) : testDecode(bytes, opts.encoding),
    encode: async (text: string, opts: { encoding: string }) => testEncode(text, opts.encoding),
    openTextDocument: async (uri: Uri, opts?: { encoding?: string }) => {
      const defaultOpen = async (targetUri: Uri, openOpts?: { encoding?: string }) => {
        const targetEncoding = openOpts?.encoding ?? "utf8";
        reopenedCalls.push({ uri: targetUri, encoding: targetEncoding });
        const existing = documents.find((entry) => entry.uri.toString() === targetUri.toString());
        const rel = path.relative(root, targetUri.fsPath).replaceAll(path.sep, "/");
        let raw = files[rel] ?? new Uint8Array();
        if (targetUri.scheme === "file") {
          try { raw = new Uint8Array(readFileSync(targetUri.fsPath)); } catch {}
        }
        const decoded = testDecode(raw, targetEncoding);
        if (existing) {
          existing.encoding = targetEncoding;
          existing.version += 1;
          existing.getText = () => decoded;
          existing.lineAt = () => ({ range: { end: decoded.length } });
          fire("open", existing);
          return existing;
        }
        const created = makeDoc(rel, targetEncoding, decoded, targetUri);
        fire("open", created);
        return created;
      };
      return openDocumentOverride ? openDocumentOverride(uri, opts, defaultOpen) : defaultOpen(uri, opts);
    },
    ...services,
  };
  return {
    folder, config, filesConfig, filesLanguageConfig, reopenedCalls, workspace, makeDoc,
    setDecodeOverride: (fn: typeof decodeOverride) => { decodeOverride = fn; },
    setOpenDocumentOverride: (fn: typeof openDocumentOverride) => { openDocumentOverride = fn; },
  };
}

function editorWindow({ on, fire }: WorkspaceFixture) {
  const warnings: { message: string; buttons: string[] }[] = [];
  const warningResponses: Array<string | undefined> = [];
  const errors: string[] = [];
  const picks: unknown[] = [];
  const shownPicks: { items: Record<string, unknown>[]; title?: string }[] = [];
  const status = {
    text: "",
    tooltip: "",
    command: "",
    backgroundColor: undefined as unknown,
    visible: false,
    show() { this.visible = true; },
    hide() { this.visible = false; },
    dispose() {},
  };

  let activeTab: { input: unknown; label: string; isPreview: boolean } | undefined;
  const tabGroups = {
    get activeTabGroup() {
      return { activeTab };
    },
    get all() {
      return [{ activeTab }];
    },
    onDidChangeTabs: on("tabs"),
    onDidChangeTabGroups: on("tabGroups"),
  };

  const window = {
    activeTextEditor: undefined as { document: MockDoc } | undefined,
    visibleTextEditors: [] as Array<{ document: MockDoc }>,
    tabGroups,
    onDidChangeActiveTextEditor: on("active"),
    onDidChangeVisibleTextEditors: on("visible"),
    createStatusBarItem: () => status,
    createWebviewPanel: () => ({ webview: { html: "", onDidDispose: () => ({ dispose() {} }) }, dispose() {}, reveal() {} }),
    registerTreeDataProvider: () => ({ dispose() {} }),
    registerFileDecorationProvider: () => ({ dispose() {} }),
    showInformationMessage: async () => undefined,
    showWarningMessage: async (message: string, ...buttons: string[]) => {
      const rawArgs = buttons as unknown[];
      const labels = (typeof rawArgs[0] === "object" && rawArgs[0] !== null ? rawArgs.slice(1) : rawArgs) as string[];
      warnings.push({ message, buttons: labels });
      return warningResponses.shift();
    },
    withProgress: async (_options: unknown, action: (progress: unknown, token: unknown) => Promise<unknown>) => {
      const cts = new Cancellation();
      return action({ report() {} }, cts.token);
    },
    showErrorMessage: async (message: string) => {
      errors.push(message);
      return undefined;
    },
    showQuickPick: async (items: Record<string, unknown>[], options: { title?: string }) => {
      shownPicks.push({ items, title: options.title });
      const pick = picks.shift();
      return typeof pick === "function" ? pick(items) : pick;
    },
    showTextDocument: async (document: MockDoc) => {
      const editor = { document };
      window.activeTextEditor = editor;
      if (!window.visibleTextEditors.some((entry) => entry.document.uri.toString() === document.uri.toString())) {
        window.visibleTextEditors = [editor];
      }
      fire("visible", window.visibleTextEditors);
      fire("active", editor);
      return editor;
    },
  };

  return {
    warnings, warningResponses, errors, picks, shownPicks, status, window,
    setActiveTab: (tab: { input: unknown; label: string; isPreview: boolean } | undefined) => {
      activeTab = tab;
    },
  };
}

const settle = async (ms = 40) => {
  await delay(ms);
  await setImmediate();
};
const waitFor = async (predicate: () => boolean, description: string): Promise<void> => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`Timed out waiting for: ${description}`);
    await delay(10);
  }
  await setImmediate();
};

async function activateEditor(
  t: TestContext,
  root: string,
  workspace: ReturnType<typeof editorWorkspace>["workspace"],
  window: ReturnType<typeof editorWindow>["window"],
) {
  const state = new Map<string, unknown>();
  const globalState = new Map<string, unknown>();
  const diagnosticsMap = new Map<string, Diagnostic[]>();
  const vscode = {
    Uri,
    TabInputTextDiff,
    Diagnostic,
    DiagnosticSeverity: { Warning: 1 },
    ThemeColor: class { public constructor(public readonly id: string) {} },
    ThemeIcon: class {},
    MarkdownString: class {},
    TreeItem: class {},
    TreeItemCollapsibleState: { None: 0, Expanded: 2 },
    StatusBarAlignment: { Right: 2 },
    ProgressLocation: { Notification: 15 },
    FileType: { File: 1, Directory: 2 },
    EventEmitter: Emitter,
    CancellationTokenSource: Cancellation,
    languages: {
      createDiagnosticCollection: () => ({
        dispose() {},
        has(uri: Uri) { return diagnosticsMap.has(uri.toString()); },
        set(uri: Uri, entries: Diagnostic[]) {
          if (entries.length === 0) diagnosticsMap.delete(uri.toString());
          else diagnosticsMap.set(uri.toString(), entries);
        },
        delete(uri: Uri) { diagnosticsMap.delete(uri.toString()); },
      }),
    },
    commands: (() => {
      const registered = new Map<string, (...args: unknown[]) => unknown>();
      return {
        registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
          registered.set(id, handler);
          return { dispose() { registered.delete(id); } };
        },
        executeCommand: async (id: string, ...args: unknown[]) => {
          const handler = registered.get(id);
          return handler ? await handler(...args) : undefined;
        },
      };
    })(),
    workspace,
    window,
  };

  const runtime = loadExtension(await bundle, vscode, {
    globals: { setTimeout, clearTimeout, URL },
  }) as Runtime;
  const subscriptions: Array<{ dispose(): void }> = [];
  const memento = {
    get: (key: string) => state.get(key),
    update: async (key: string, value: unknown) => { state.set(key, value); },
  };
  const globalMemento = {
    get: (key: string) => globalState.get(key),
    update: async (key: string, value: unknown) => { globalState.set(key, value); },
    setKeysForSync: () => undefined,
  };
  runtime.activate({
    workspaceState: memento,
    globalState: globalMemento,
    subscriptions,
    extensionPath: process.cwd(),
    globalStorageUri: Uri.file(path.join(root, "storage")),
  } as unknown as import("vscode").ExtensionContext);
  t.after(() => subscriptions.forEach((item) => item.dispose()));

  const currentInspection = (doc: MockDoc) =>
    runtime.currentFileInspection(doc as unknown as import("vscode").TextDocument);

  return {
    runtime,
    state,
    command: async (name: string, ...args: unknown[]) =>
      vscode.commands.executeCommand(`autoEncoding.${name}`, ...args),
    diagnosticsFor: (name: string) => diagnosticsMap.get(Uri.file(path.join(root, name)).toString()) ?? [],
    diagnosticsForUri: (uri: Uri) => diagnosticsMap.get(uri.toString()) ?? [],
    currentInspection,
  };
}

export async function harness(t: TestContext, files: Record<string, Uint8Array>) {
  const fixture = await workspaceFixture(t, files);
  const { root, events, fire } = fixture;
  const model = editorWorkspace(fixture, files);
  const ui = editorWindow(fixture);
  const { workspace, makeDoc } = model;
  const { window, warnings } = ui;
  const documents = workspace.textDocuments;
  const extension = await activateEditor(t, root, workspace, window);
  const { currentInspection } = extension;

  function openVisibleWithoutWait(name: string, encoding = "utf8", uriOverride?: Uri, initialText?: string) {
    const doc = makeDoc(name, encoding, initialText, uriOverride);
    const editor = { document: doc };
    window.activeTextEditor = editor;
    window.visibleTextEditors = [editor];
    fire("open", doc);
    fire("visible", [editor]);
    fire("active", editor);
    return doc;
  }

  return {
    ...model,
    ...ui,
    root,
    files,
    ...extension,
    events,
    openVisibleWithoutWait,
    openVisible: async (name: string, encoding = "utf8", ready?: (doc: MockDoc) => boolean) => {
      const doc = openVisibleWithoutWait(name, encoding);
      if (ready) await waitFor(() => ready(doc), name);
      else await waitFor(() => currentInspection(doc) !== undefined || warnings.length > 0, name);
      await settle(40);
      return doc;
    },
    openBackground: async (name: string, encoding = "utf8", uriOverride?: Uri, initialText?: string) => {
      const doc = makeDoc(name, encoding, initialText, uriOverride);
      fire("open", doc);
      await settle();
      return doc;
    },
    hideEditors: async () => {
      window.activeTextEditor = undefined;
      window.visibleTextEditors = [];
      fire("visible", []);
      fire("active", undefined);
      await settle();
    },
    closeDoc: async (doc: MockDoc) => {
      doc.isClosed = true;
      const key = doc.uri.toString();
      const idx = documents.findIndex((entry) => entry.uri.toString() === key);
      if (idx >= 0) documents.splice(idx, 1);
      window.visibleTextEditors = window.visibleTextEditors.filter((entry) => entry.document.uri.toString() !== key);
      if (window.activeTextEditor?.document.uri.toString() === key) {
        window.activeTextEditor = window.visibleTextEditors[0];
      }
      fire("close", doc);
      await settle();
    },
    showExistingInEditor: async (doc: MockDoc, ready?: () => boolean) => {
      const editor = { document: doc };
      window.activeTextEditor = editor;
      window.visibleTextEditors = [editor];
      fire("visible", [editor]);
      fire("active", editor);
      if (ready) {
        await waitFor(ready, doc.fileName);
        await settle(40);
      } else {
        await settle();
      }
    },
    editDoc: async (doc: MockDoc, newText: string) => {
      doc.isDirty = true;
      doc.version += 1;
      doc.getText = () => newText;
      doc.lineAt = () => ({ range: { end: newText.length } });
      fire("edit", { document: doc, contentChanges: [{ text: newText }] });
      await settle(10);
    },
    saveDoc: async (doc: MockDoc, writtenBytes?: Uint8Array, options: { fireFileChange?: boolean } = {}) => {
      fire("willSave", { document: doc });
      await settle(10);
      const rel = path.relative(root, doc.uri.fsPath).replaceAll(path.sep, "/");
      const bytes = writtenBytes ?? testEncode(doc.getText(), doc.encoding);
      files[rel] = bytes;
      await writeFile(doc.uri.fsPath, bytes);
      doc.isDirty = false;
      doc.version += 1;
      fire("save", doc);
      await settle(10);
      if (options.fireFileChange !== false) {
        fire("fileChange", doc.uri);
      }
      await settle();
    },
    fireFileChange: async (name: string) => {
      fire("fileChange", Uri.file(path.join(root, name)));
      await settle();
    },
    fireConfigChange: async (section = "autoEncoding") => {
      fire("configuration", { affectsConfiguration: (target: string) => target === section || target.startsWith(`${section}.`) });
      await settle();
    },
    fireWorkspaceFoldersChange: async (folders: Array<typeof model.folder>) => {
      workspace.workspaceFolders = folders;
      fire("folders", { added: [], removed: [] });
      await settle();
    },
    waitFor,
    settle,
  };
}

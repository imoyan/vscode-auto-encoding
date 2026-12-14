import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type TestContext } from "node:test";
import { bundleExtension, loadExtension } from "./extensionRuntime.js";
import type * as vscode from "vscode";
import { SJIS_JA, EUC_JA, AMBIGUOUS_KANA, TIED_KANJI } from "./encodingSamples.js";
import { normalizeFileFsPath } from "./editorDocuments.js";

type Runtime = typeof import("../../src/editorEncoding.js");
const bundle = bundleExtension(`
  export * from "./src/editorEncoding.ts";
`);

export class Uri {
  public constructor(public scheme: string, public path: string, public query = "", public fragment = "") {}
  public get fsPath(): string { return this.path; }
  public static from(value: { scheme: string; path: string }): Uri { return new Uri(value.scheme, value.path); }
  public static parse(value: string): Uri { return Uri.file(value.slice("file://".length)); }
  public static file(value: string): Uri { return new Uri("file", normalizeFileFsPath(value)); }
  public with(change: { query?: string; fragment?: string }): Uri {
    return new Uri(this.scheme, this.path, change.query ?? this.query, change.fragment ?? this.fragment);
  }
  public toString(): string { return `${this.scheme}://${this.path}${this.query ? `?${this.query}` : ""}`; }
}
export class TabInputText { public constructor(public uri: Uri) {} }
export class TabInputTextDiff { public constructor(public original: Uri, public modified: Uri) {} }
export interface Doc { uri: Uri; fileName: string; encoding: string; isDirty: boolean; version: number; getText(): string }

function testDecode(bytes: Uint8Array, encoding: string): string {
  if (encoding === "utf8" || encoding === "utf8bom") {
    const start = encoding === "utf8bom" && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start));
  }
  if (encoding === "shiftjis") return new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
  if (encoding === "eucjp") return new TextDecoder("euc-jp", { fatal: true }).decode(bytes);
  if (encoding === "utf16le" || encoding === "utf16be") {
    const start = (encoding === "utf16le" && bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (encoding === "utf16be" && bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0;
    const body = bytes.subarray(start);
    if (body.byteLength % 2 !== 0) throw new Error("odd utf16");
    const le = encoding === "utf16le" ? body : Uint8Array.from(body, (_, i) => body[i % 2 === 0 ? i + 1 : i - 1]!);
    return new TextDecoder("utf-16le", { fatal: true }).decode(le);
  }
  throw new Error(`unsupported test encoding: ${encoding}`);
}

function testEncode(text: string, encoding: string): Uint8Array {
  if (encoding === "utf8") return new TextEncoder().encode(text);
  if (encoding === "utf8bom") return Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
  if (encoding === "utf16le") return new Uint8Array(Buffer.from(text, "utf16le"));
  if (encoding === "utf16be") {
    const le = Buffer.from(text, "utf16le");
    return Uint8Array.from(le, (_, i) => le[i % 2 === 0 ? i + 1 : i - 1]!);
  }
  if (Array.from(text).every((ch) => ch.charCodeAt(0) < 0x80)) return new TextEncoder().encode(text);
  if (encoding === "shiftjis") {
    if (text === "日本語\n") return SJIS_JA;
    if (text === "､｢､､\n") return AMBIGUOUS_KANA;
    if (text === "琲琲\n") return TIED_KANJI;
    throw new Error("unrepresentable in shiftjis fixture");
  }
  if (encoding === "eucjp") {
    if (text === "日本語\n") return EUC_JA;
    if (text === "あい\n") return AMBIGUOUS_KANA;
    if (text === "琥琥\n") return TIED_KANJI;
    throw new Error("unrepresentable in eucjp fixture");
  }
  throw new Error(`unsupported test encoding: ${encoding}`);
}

export async function harness(t: TestContext, options: { rule?: string; autoReopenGitComparison?: boolean; preview?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "git-comparison-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = path.join(root, "a.dat");
  await writeFile(filePath, "saved\n");
  const config: Record<string, unknown> = {
    rules: options.rule ? [{ pattern: "**/*.dat", encoding: options.rule }] : [],
    autoReopenGitComparison: options.autoReopenGitComparison,
  };
  const folder = { uri: Uri.file(root), name: "workspace", index: 0 };
  const fileUri = Uri.file(filePath);
  const headUri = new Uri("git", filePath, "ref=HEAD");
  const indexUri = new Uri("git", filePath, "ref=~");
  const gitBlobs = new Map<string, Uint8Array>();
  const documents: Doc[] = [];
  const doc = (uri: Uri, encoding = "utf8"): Doc => {
    const entry: Doc = { uri, fileName: uri.fsPath, encoding, isDirty: false, version: 1, getText: () => "text" };
    documents.push(entry);
    return entry;
  };
  const opened: { uri: Uri; encoding: string }[] = [];
  const shownDocs: { doc: Doc; options: unknown }[] = [];
  const commands: unknown[][] = [];
  const picks: unknown[] = [];
  const shown: { items: Record<string, unknown>[]; title?: string }[] = [];
  const errors: string[] = [];
  let tab: { input: unknown; label: string; isPreview: boolean } | undefined;
  let extraTabs: Array<{ input: unknown; label: string; isPreview: boolean }> = [];
  const hooks: {
    gitApi?: unknown;
    backup?: Uri;
    provider?: { provideTextDocumentContent: (uri: Uri) => string };
    preview?: string;
    onOpen?: () => void;
    onShowDoc?: (doc: Doc) => void;
    command?: (args: unknown[]) => unknown;
  } = {};
  const vsc = {
    Uri, TabInputText, TabInputTextDiff, FileType: { File: 1 }, ThemeColor: class { constructor(public id: string) {} },
    EventEmitter: class { public event = () => undefined; public fire(): void {} },
    DiagnosticSeverity: { Warning: 1 }, Diagnostic: class {},
    extensions: { getExtension: () => ({ activate: async () => ({ getAPI: () => hooks.gitApi }) }) },
    workspace: {
      isTrusted: true,
      textDocuments: documents,
      getWorkspaceFolder: (uri: Uri) => normalizeFileFsPath(uri.path).startsWith(folder.uri.path) ? folder : undefined,
      getConfiguration: (section: string) => ({
        get: (key: string, fallback?: unknown) => section === "files" ? fallback : config[key] ?? fallback,
      }),
      decode: async (bytes: Uint8Array, opts: { encoding: string }) => testDecode(bytes, opts.encoding),
      encode: async (text: string, opts: { encoding: string }) => testEncode(text, opts.encoding),
      fs: {
        stat: async (uri: Uri) => {
          const blob = gitBlobs.get(uri.toString());
          if (!blob) throw new Error("missing git blob");
          return { type: 1, size: blob.byteLength, mtime: 1 };
        },
        readFile: async (uri: Uri) => {
          const blob = gitBlobs.get(uri.toString());
          if (!blob) throw new Error("missing git blob");
          return blob;
        },
      },
      registerTextDocumentContentProvider: (_scheme: string, provider: NonNullable<typeof hooks.provider>) => {
        hooks.provider = provider;
        return { dispose: () => { hooks.provider = undefined; } };
      },
      openTextDocument: async (uri: Uri, open: { encoding: string }) => {
        if (uri.scheme === "auto-encoding-preview") {
          hooks.preview = hooks.provider?.provideTextDocumentContent(uri);
          return doc(uri);
        }
        opened.push({ uri, encoding: open.encoding });
        hooks.onOpen?.();
        const existing = documents.find((entry) => entry.uri.toString() === uri.toString()) ?? doc(uri);
        existing.encoding = open.encoding;
        return existing;
      },
    },
    window: {
      activeTextEditor: undefined as { document: Doc } | undefined,
      visibleTextEditors: [] as Array<{ document: Doc }>,
      get tabGroups() {
        return {
          activeTabGroup: { activeTab: tab },
          all: [
            ...(tab ? [{ activeTab: tab }] : []),
            ...extraTabs.map((activeTab) => ({ activeTab })),
          ],
        };
      },
      showTextDocument: async (document: Doc, showOptions?: unknown) => {
        shownDocs.push({ doc: document, options: showOptions });
        hooks.onShowDoc?.(document);
        vsc.window.activeTextEditor = { document };
        return vsc.window.activeTextEditor;
      },
      showOpenDialog: async () => hooks.backup ? [hooks.backup] : undefined,
      showQuickPick: async (items: Record<string, unknown>[], quickPick: { title?: string }) => {
        shown.push({ items, title: quickPick.title });
        const pick = picks.shift();
        return typeof pick === "function" ? pick(items) : pick;
      },
      showErrorMessage: async (message: string) => { errors.push(message); },
      showInformationMessage: async () => undefined,
    },
    commands: { executeCommand: async (...args: unknown[]) => { commands.push(args); return hooks.command?.(args); } },
  };
  const runtime = loadExtension(await bundle, vsc) as Runtime;
  const status = { text: "", tooltip: "", command: "", backgroundColor: undefined as unknown, show() {}, hide() {} };
  return {
    runtime, root, filePath, fileUri, headUri, indexUri, gitBlobs, documents, doc, opened, shownDocs, commands, picks, shown, errors, status,
    config, vsc, hooks,
    show: (original: Uri, modified: Uri) => {
      tab = { input: new TabInputTextDiff(original, modified), label: "a.dat (Working Tree)", isPreview: options.preview ?? false };
      vsc.window.activeTextEditor = { document: documents.find((entry) => entry.uri.toString() === modified.toString())! };
    },
    showMultiDiff: (pairs: Array<[Uri, Uri]>, activeUri?: Uri) => {
      tab = {
        input: { textDiffs: pairs.map(([original, modified]) => new TabInputTextDiff(original, modified)) },
        label: "Changes",
        isPreview: options.preview ?? false,
      };
      const targetUri = activeUri ?? pairs[0]![1];
      vsc.window.activeTextEditor = { document: documents.find((entry) => entry.uri.toString() === targetUri.toString())! };
    },
    showSingle: (uri: Uri) => {
      tab = { input: new TabInputText(uri), label: path.basename(uri.path), isPreview: options.preview ?? false };
      vsc.window.activeTextEditor = { document: documents.find((entry) => entry.uri.toString() === uri.toString())! };
    },
    showUnknownTab: (visibleDocs: readonly Doc[], activeDoc?: Doc) => {
      tab = { input: undefined, label: "Changes", isPreview: false };
      extraTabs = [];
      vsc.window.visibleTextEditors = visibleDocs.map((entry) => ({ document: entry }));
      vsc.window.activeTextEditor = activeDoc ? { document: activeDoc } : undefined;
    },
    setTabs: (
      primary: { input: unknown; label: string; isPreview: boolean } | undefined,
      others: Array<{ input: unknown; label: string; isPreview: boolean }> = [],
      visibleDocs: readonly Doc[] = [],
      activeDoc?: Doc,
    ) => {
      tab = primary;
      extraTabs = others;
      vsc.window.visibleTextEditors = visibleDocs.map((entry) => ({ document: entry }));
      vsc.window.activeTextEditor = activeDoc ? { document: activeDoc } : undefined;
    },
    switchTab: () => { tab = { input: new TabInputTextDiff(Uri.file("/other-a"), Uri.file("/other-b")), label: "other", isPreview: true }; },
    align: () => runtime.alignActiveComparison(),
    inspect: (target?: unknown) =>
      (runtime.inspectActiveFile as (target?: unknown) => Promise<void>)(target),
    updateStatus: (document: Doc) => runtime.updateStatus(status as unknown as vscode.StatusBarItem, document as unknown as vscode.TextDocument),
    encodings: () => Object.fromEntries(documents.map((entry) => [entry.uri.scheme + (entry.uri.query || ""), entry.encoding])),
  };
}

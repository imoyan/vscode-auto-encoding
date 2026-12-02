import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import type * as vscode from "vscode";

type Runtime = typeof import("../src/editorEncoding.js");
const bundle = build({
  entryPoints: ["src/editorEncoding.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["vscode"],
});

function normalizeFileFsPath(value: string): string {
  return /^[A-Z]:[\\/]/.test(value) ? `${value.slice(0, 1).toLowerCase()}${value.slice(1)}` : value;
}

class Uri {
  public constructor(public scheme: string, public path: string, public query = "", public fragment = "") {}
  public get fsPath(): string { return this.path; }
  public static file(value: string): Uri { return new Uri("file", normalizeFileFsPath(value)); }
  public with(change: { query?: string; fragment?: string }): Uri {
    return new Uri(this.scheme, this.path, change.query ?? this.query, change.fragment ?? this.fragment);
  }
  public toString(): string { return `${this.scheme}://${this.path}${this.query ? `?${this.query}` : ""}`; }
}
class TabInputText { public constructor(public uri: Uri) {} }
class TabInputTextDiff { public constructor(public original: Uri, public modified: Uri) {} }
interface Doc { uri: Uri; fileName: string; encoding: string; isDirty: boolean; version: number; getText(): string }

// Real Japanese byte sequences: SJIS_JA is invalid UTF-8 and invalid EUC-JP; EUC_JA ends in 0xEC 0x0A (invalid SJIS); AMBIGUOUS_KANA (0xA4 0xA2 0xA4 0xA4 0x0A) round-trips in both SJIS and EUC-JP.
const SJIS_JA = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]);
const EUC_JA = Uint8Array.from([0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec, 0x0a]);
const AMBIGUOUS_KANA = Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0a]);
const TIED_KANJI = Uint8Array.from([0xe0, 0xe8, 0xe0, 0xe8, 0x0a]);
const UTF8_JA = new TextEncoder().encode("あ\n");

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

async function harness(t: TestContext, options: { rule?: string; autoReopenGitComparison?: boolean; preview?: boolean } = {}) {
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
    onOpen?: () => void;
    onShowDoc?: (doc: Doc) => void;
    command?: (args: unknown[]) => unknown;
  } = {};
  const vsc = {
    Uri, TabInputText, TabInputTextDiff, FileType: { File: 1 }, ThemeColor: class { constructor(public id: string) {} },
    EventEmitter: class { public event = () => undefined; public fire(): void {} },
    DiagnosticSeverity: { Warning: 1 }, Diagnostic: class {},
    workspace: {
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
      openTextDocument: async (uri: Uri, open: { encoding: string }) => {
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
  const module = { exports: {} };
  const nativeRequire = createRequire(path.join(process.cwd(), "package.json"));
  runInNewContext((await bundle).outputFiles[0]!.text, {
    module, exports: module.exports, Buffer, process, console, TextDecoder, TextEncoder,
    require: (name: string) => name === "vscode" ? vsc : nativeRequire(name),
  });
  const runtime = module.exports as Runtime;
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

test("a configured rule reopens both Git comparison sides in place without re-invoking vscode.diff", async (t) => {
  const h = await harness(t, { rule: "shiftjis", preview: true });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.shownDocs, []);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.commands, []);
});

test("an unsaved working file is never reopened while its Git side still follows the rule", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri); const working = h.doc(h.fileUri); working.isDirty = true;
  h.show(h.headUri, h.fileUri);
  await h.align();
  assert.deepEqual(h.opened.map((entry) => entry.uri.scheme), ["git"]);
  assert.equal(working.encoding, "utf8");
});

test("without a rule the Git side follows a working file already opened in a non-default encoding", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "shiftjis" }]);
  const second = await harness(t);
  second.doc(second.headUri); second.doc(second.fileUri);
  second.show(second.headUri, second.fileUri);
  assert.equal(await second.align(), false);
  assert.deepEqual(second.opened, []);
});

test("staged and history comparisons (Git on both sides) use the open working file's encoding", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri); h.doc(h.indexUri); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.indexUri);
  await h.align();
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["shiftjis", "shiftjis"]);
  assert.deepEqual(h.opened.map((entry) => entry.uri.query), ["ref=HEAD", "ref=~"]);
});

test("autoReopenGitComparison=false leaves comparisons alone", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, []);
});

test("comparisons without a Git side are not touched automatically", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const other = h.doc(Uri.file(path.join(h.root, "b.dat"))); h.doc(h.fileUri);
  h.show(other.uri, h.fileUri);
  assert.equal(await h.align(), false);
});

test("the status bar explains matches, mismatches and unconfigured files", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const head = h.doc(h.headUri, "utf8"); const working = h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(warning\) Left \(Git\): UTF-8 \/ Right \(Working\): Shift JIS/);
  assert.ok(h.status.backgroundColor);
  assert.match(String(h.status.tooltip), /One side differs from the expected encoding/);
  assert.match(String(h.status.tooltip), /never modifies files/);
  head.encoding = "shiftjis";
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(symbol-text\) /);
  assert.equal(h.status.backgroundColor, undefined);

  const plain = await harness(t);
  const file = plain.doc(plain.fileUri, "shiftjis");
  plain.updateStatus(file);
  assert.equal(plain.status.text, "$(symbol-text) Shift JIS / CP932");
  assert.match(String(plain.status.tooltip), /preserved in VS Code Git comparisons/);
});

test("normal editor status distinguishes current decoding from the effective rule", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const doc = h.doc(h.fileUri, "utf8");
  h.updateStatus(doc);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932");
  assert.match(String(h.status.tooltip), /Source: workspace \/ \*\*\/\*\.dat/);
  doc.encoding = "shiftjis";
  h.updateStatus(doc);
  assert.equal(h.status.text, "$(symbol-text) Shift JIS / CP932");
  assert.match(String(h.status.tooltip), /Open: Shift JIS \/ CP932/);
});

test("the menu reopens both comparison sides at the expected encoding without saving", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "expected"));
  await h.inspect();
  assert.match(h.shown[0]!.title!, /Left \(Git\): UTF-8 \/ Right \(Working\): UTF-8/);
  assert.ok(h.shown[0]!.items.some((item) => item.action === "registerFolder"));
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["shiftjis", "shiftjis"]);
  assert.deepEqual(h.errors, []);
});

test("a single side can be reopened on purpose and stays that way", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri, "shiftjis"); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "original"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.inspect();
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "utf8" }]);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "utf8" }]);
});

test("the menu refuses to reopen an unsaved side but still reopens the other", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); const working = h.doc(h.fileUri); working.isDirty = true;
  h.show(h.headUri, h.fileUri);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "expected"));
  await h.inspect();
  assert.deepEqual(h.opened.map((entry) => entry.uri.scheme), ["git"]);
  assert.ok(h.errors.some((message) => message.includes("unsaved changes")));
});

test("a comparison the user has navigated away from is not restored after reopening", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.hooks.onOpen = () => h.switchTab();
  await h.align();
  assert.equal(h.opened.length, 2);
  assert.deepEqual(h.commands, []);
});

test("cancelling the registration picker never reopens the document", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri, "utf16le");
  h.show(h.headUri, h.fileUri);
  h.hooks.command = () => false;
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule" || item.action === "convertFile"), false);
    return items.find((item) => item.action === "registerFile");
  });
  await h.inspect();
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.commands.map((call) => call[0]), ["autoEncoding.configureFile"]);
});

test("a saved registration reopens both comparison sides at the new rule", async (t) => {
  const h = await harness(t, { autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.hooks.command = () => { h.config.rules = [{ pattern: "**/*.dat", encoding: "eucjp" }]; return true; };
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "registerFolder"));
  await h.inspect();
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["eucjp", "eucjp"]);
});

test("reopening only the working side keeps the Git side as it is without a rule", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri, "shiftjis"); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "modified"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "eucjp"),
  );
  await h.inspect();
  assert.deepEqual(h.opened, [{ uri: h.fileUri, encoding: "eucjp" }]);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, [{ uri: h.fileUri, encoding: "eucjp" }]);
});

test("unconfigured working-tree and staged/history comparisons auto-detect unambiguous Shift JIS and EUC-JP", async (t) => {
  // (1) Working tree diff (git: vs file:) without rule or prior open
  const working = await harness(t);
  await writeFile(working.filePath, SJIS_JA);
  working.gitBlobs.set(working.headUri.toString(), SJIS_JA);
  working.doc(working.headUri);
  const workingDoc = working.doc(working.fileUri);
  working.show(working.headUri, working.fileUri);
  assert.equal(await working.align(), true);
  assert.deepEqual(working.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });
  working.updateStatus(workingDoc);
  assert.equal(
    working.status.text,
    "$(symbol-text) Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932",
  );
  assert.match(String(working.status.tooltip), /auto-detected from bytes/);

  // (2) Staged / commit-to-commit diff (git: vs git:) when working file is not open
  const staged = await harness(t);
  staged.gitBlobs.set(staged.headUri.toString(), EUC_JA);
  staged.gitBlobs.set(staged.indexUri.toString(), EUC_JA);
  staged.doc(staged.headUri);
  const stagedRight = staged.doc(staged.indexUri);
  staged.show(staged.headUri, staged.indexUri);
  assert.equal(await staged.align(), true);
  assert.deepEqual(staged.encodings(), { "gitref=HEAD": "eucjp", "gitref=~": "eucjp" });
  staged.updateStatus(stagedRight);
  assert.equal(staged.status.text, "$(symbol-text) Left (Git): EUC-JP / Right (Git): EUC-JP");
});

test("an empty or pure-ASCII comparison side aligns to its unambiguous counterpart", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), new TextEncoder().encode("ascii header\n"));
  h.doc(h.headUri);
  const working = h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(symbol-text\) /);
});

test("encoding conversion commits keep each side readable instead of forcing mojibake", async (t) => {
  // Rule is UTF-8 after migrating from Shift JIS; HEAD still has Shift JIS bytes.
  const h = await harness(t, { rule: "utf8" });
  await writeFile(h.filePath, UTF8_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.doc(h.headUri, "utf8");
  const working = h.doc(h.fileUri, "utf8");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "utf8" });
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(warning\) Left \(Git\): Shift JIS \/ CP932 \/ Right \(Working\): UTF-8$/);
  assert.ok(h.status.backgroundColor);
  assert.match(String(h.status.tooltip), /displaying the detected encoding to prevent mojibake/);
});

test("a CP932 rule does not reopen a UTF-8 working file in the Git comparison", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  await writeFile(h.filePath, UTF8_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.doc(h.headUri, "utf8");
  const working = h.doc(h.fileUri, "utf8");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "shiftjis" }]);
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(warning\).*Right \(Working\): UTF-8$/);
  assert.match(String(h.status.tooltip), /One side differs from the configured rule/);
});

test("a Git counterpart does not choose an encoding for an ambiguous working file with a different rule", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  await writeFile(h.filePath, AMBIGUOUS_KANA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.doc(h.headUri, "utf8");
  const working = h.doc(h.fileUri, "utf8");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "shiftjis" }]);
  h.updateStatus(working);
  assert.match(String(h.status.tooltip), /Multiple encoding candidates/);
});

test("ambiguous comparisons align when likely or disambiguated by counterpart while keeping close ties conservative", async (t) => {
  // 1. Close tie (TIED_KANJI) on both sides -> keep UTF-8, warn with candidates, allow 1-click candidate reopen from menu top
  const both = await harness(t);
  await writeFile(both.filePath, TIED_KANJI);
  both.gitBlobs.set(both.headUri.toString(), TIED_KANJI);
  both.doc(both.headUri);
  const working = both.doc(both.fileUri);
  both.show(both.headUri, both.fileUri);
  assert.equal(await both.align(), false);
  assert.deepEqual(both.opened, []);
  both.updateStatus(working);
  assert.match(both.status.text, /^\$\(warning\) Left \(Git\): UTF-8 \/ Right \(Working\): UTF-8 \(candidates\)$/);
  assert.match(String(both.status.tooltip), /candidates: Shift JIS \/ CP932 \/ EUC-JP/);
  both.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items[0]?.action, "candidate");
    assert.match(String(items[0]?.description), /^Both sides/);
    assert.match(String(items[0]?.detail), /^Right L1: /);
    return items.find((item) => item.action === "candidate" && item.encoding === "eucjp");
  });
  await both.inspect();
  assert.deepEqual(both.encodings(), { "gitref=HEAD": "eucjp", file: "eucjp" });

  // 2. Overwhelmingly likely (AMBIGUOUS_KANA -> EUC-JP) aligns both sides automatically and keeps candidates in QuickPick
  const likelyDiff = await harness(t);
  await writeFile(likelyDiff.filePath, AMBIGUOUS_KANA);
  likelyDiff.gitBlobs.set(likelyDiff.headUri.toString(), AMBIGUOUS_KANA);
  likelyDiff.doc(likelyDiff.headUri);
  const likelyWork = likelyDiff.doc(likelyDiff.fileUri);
  likelyDiff.show(likelyDiff.headUri, likelyDiff.fileUri);
  assert.equal(await likelyDiff.align(), true);
  assert.deepEqual(likelyDiff.encodings(), { "gitref=HEAD": "eucjp", file: "eucjp" });
  likelyDiff.updateStatus(likelyWork);
  assert.equal(likelyDiff.status.text, "$(symbol-text) Left (Git): EUC-JP / Right (Working): EUC-JP");
  assert.equal(likelyDiff.status.backgroundColor, undefined);
  assert.match(String(likelyDiff.status.tooltip), /estimated from candidates/);

  // 3. Unambiguous counterpart (HEAD = SJIS_JA) wins over statistical guess on shortened working side (AMBIGUOUS_KANA)
  const hardWins = await harness(t);
  await writeFile(hardWins.filePath, AMBIGUOUS_KANA);
  hardWins.gitBlobs.set(hardWins.headUri.toString(), SJIS_JA);
  hardWins.doc(hardWins.headUri);
  hardWins.doc(hardWins.fileUri);
  hardWins.show(hardWins.headUri, hardWins.fileUri);
  assert.equal(await hardWins.align(), true);
  assert.deepEqual(hardWins.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });

  // 4. Counterpart is uniquely UTF-8 while Git side is tied -> picking EUC-JP candidate reopens ONLY the ambiguous Git side
  const mixed = await harness(t);
  await writeFile(mixed.filePath, UTF8_JA);
  mixed.gitBlobs.set(mixed.headUri.toString(), TIED_KANJI);
  mixed.doc(mixed.headUri, "utf8");
  const mixedWork = mixed.doc(mixed.fileUri, "utf8");
  mixed.show(mixed.headUri, mixed.fileUri);
  assert.equal(await mixed.align(), false);
  mixed.updateStatus(mixedWork);
  assert.match(mixed.status.text, /\(candidates\)$/);
  mixed.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule" || item.action === "convertFile"), false);
    const candidate = items.find((item) => item.action === "candidate" && item.encoding === "eucjp");
    assert.match(String(candidate?.description), /^Left side \(Git\) only/);
    assert.match(String(candidate?.detail), /^Left L1: /);
    return candidate;
  });
  await mixed.inspect();
  assert.deepEqual(mixed.encodings(), { "gitref=HEAD": "eucjp", file: "utf8" });
});

test("an already-open working file keeps its compatible non-default encoding even when compared with a different Git encoding", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, AMBIGUOUS_KANA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.doc(h.headUri, "utf8");
  const working = h.doc(h.fileUri, "eucjp");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "eucjp" });
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(warning\) Left \(Git\): Shift JIS \/ CP932 \/ Right \(Working\): EUC-JP$/);
  assert.match(String(h.status.tooltip), /Left and right sides use different encodings/);
});

test("single-side Git views (such as deleted files) auto-detect encoding and allow rule registration", async (t) => {
  const h = await harness(t, { preview: true });
  const deletedPath = path.join(h.root, "deleted.dat");
  const deletedGitUri = new Uri("git", deletedPath, "ref=HEAD");
  h.gitBlobs.set(deletedGitUri.toString(), SJIS_JA);
  const gitDoc = h.doc(deletedGitUri, "utf8");
  h.showSingle(deletedGitUri);

  assert.equal(await h.align(), true);
  assert.equal(gitDoc.encoding, "shiftjis");
  assert.deepEqual(h.shownDocs, []);
  assert.deepEqual(h.commands, []);
  h.updateStatus(gitDoc);
  assert.equal(h.status.text, "$(symbol-text) Git: Shift JIS / CP932");

  // Registering a file rule from a deleted Git document passes the git: URI so missing disk files do not fail
  h.hooks.command = (args) => {
    assert.equal((args[1] as Uri).scheme, "git");
    h.config.rules = [{ pattern: "deleted.dat", encoding: "shiftjis" }];
    return true;
  };
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule" || item.action === "convertFile"), false);
    return items.find((item) => item.action === "registerFile");
  });
  await h.inspect();
  assert.equal(h.commands.at(-1)?.[0], "autoEncoding.configureFile");
  h.updateStatus(gitDoc);
  assert.equal(h.status.text, "$(symbol-text) Git: Shift JIS / CP932");
});

test("rename comparisons inherit open working file encoding or rule fallback across paths", async (t) => {
  const h = await harness(t);
  const oldGit = new Uri("git", path.join(h.root, "old-dir", "before.txt"), "ref=HEAD");
  const newFile = Uri.file(path.join(h.root, "legacy", "after.txt"));
  await writeFile(h.filePath, "placeholder");
  h.doc(oldGit, "utf8");
  h.doc(newFile, "shiftjis");
  h.show(oldGit, newFile);
  assert.equal(await h.align(), true);
  assert.equal(h.documents.find((d) => d.uri === oldGit)?.encoding, "shiftjis");

  const byRule = await harness(t);
  byRule.config.rules = [{ pattern: "legacy/**", encoding: "eucjp" }];
  const oldRuleGit = new Uri("git", path.join(byRule.root, "outside", "before.txt"), "ref=HEAD");
  const newRuleGit = new Uri("git", path.join(byRule.root, "legacy", "after.txt"), "ref=~");
  byRule.doc(oldRuleGit, "utf8");
  byRule.doc(newRuleGit, "utf8");
  byRule.show(oldRuleGit, newRuleGit);
  assert.equal(await byRule.align(), true);
  assert.equal(byRule.documents.find((d) => d.uri === oldRuleGit)?.encoding, "eucjp");
  assert.equal(byRule.documents.find((d) => d.uri === newRuleGit)?.encoding, "eucjp");
});

test("multi-diff tabs align loaded reopenable sides without calling vscode.diff and skip virtual/unloaded entries", async (t) => {
  const h = await harness(t);
  const secondPath = path.join(h.root, "second.txt");
  const secondFile = Uri.file(secondPath);
  const unloadedPath = path.join(h.root, "unloaded.txt");
  const unloadedFile = Uri.file(unloadedPath);
  const unloadedGit = new Uri("git", unloadedPath, "ref=HEAD");
  const virtualOriginal = new Uri("chat-editing-snapshot-text-model", secondPath, "session=1");
  await writeFile(h.filePath, SJIS_JA);
  await writeFile(secondPath, SJIS_JA);
  await writeFile(unloadedPath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.gitBlobs.set(unloadedGit.toString(), SJIS_JA);

  h.doc(h.headUri, "utf8");
  h.doc(h.fileUri, "utf8");
  const virtualDoc = h.doc(virtualOriginal, "utf8");
  const secondDoc = h.doc(secondFile, "utf8");

  h.showMultiDiff([[h.headUri, h.fileUri], [virtualOriginal, secondFile], [unloadedGit, unloadedFile]], secondFile);
  assert.equal(await h.align(), true);

  assert.equal(h.documents.find((d) => d.uri === h.headUri)?.encoding, "shiftjis");
  assert.equal(h.documents.find((d) => d.uri === h.fileUri)?.encoding, "shiftjis");
  assert.equal(secondDoc.encoding, "shiftjis");
  assert.equal(virtualDoc.encoding, "utf8");
  assert.equal(h.opened.some((entry) => entry.uri.toString() === unloadedFile.toString() || entry.uri.toString() === unloadedGit.toString()), false);
  assert.equal(h.commands.length, 0);
  assert.equal(h.opened.some((entry) => entry.uri.scheme === "chat-editing-snapshot-text-model"), false);

  h.updateStatus(secondDoc);
  assert.match(String(h.status.text), /Left \(Original \(Virtual\)\): UTF-8 \/ Right \(Working\): Shift JIS \/ CP932/);
  assert.match(String(h.status.tooltip), /Virtual snapshot sides cannot change encoding/);

  h.vsc.window.activeTextEditor = undefined as unknown as { document: Doc };
  h.picks.push((items: Record<string, unknown>[]) => {
    const choose = items.find((item) => item.action === "choose");
    assert.equal(choose?.description, "Both sides · keep diff view");
    return undefined;
  });
  await h.inspect();

  h.vsc.window.activeTextEditor = { document: secondDoc };
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "original"), false);
    assert.equal(items.some((item) => item.action === "modified"), true);
    const choose = items.find((item) => item.action === "choose");
    assert.equal(choose?.description, "Working / Git side only · keep diff view");
    const openWorking = items.find((item) => item.action === "openWorkingFile");
    assert.ok(openWorking, "openWorkingFile action should be offered");
    return openWorking;
  });
  await h.inspect();
  assert.equal(h.shownDocs.at(-1)?.doc.uri.toString(), secondFile.toString());
});

test("embedded git diff views outside tabGroups align git and working file sides via hintUri without calling vscode.diff", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  const gitDoc = h.doc(h.headUri, "utf8");
  const workingDoc = h.doc(h.fileUri, "utf8");

  // No diff tab in tabGroups (e.g. Agents Window inline Changes pane while chat tab is active)
  assert.equal(await (h.runtime.alignActiveComparison as (hint?: unknown) => Promise<boolean>)(h.headUri), true);
  assert.equal(gitDoc.encoding, "shiftjis");
  assert.equal(workingDoc.encoding, "shiftjis");
  assert.equal(h.commands.length, 0);
});

test("concurrent embedded git hints are queued and all aligned without dropping intermediate files", async (t) => {
  const h = await harness(t);
  const path2 = path.join(h.root, "second.dat");
  const path3 = path.join(h.root, "third.dat");
  const file2 = Uri.file(path2);
  const file3 = Uri.file(path3);
  const git2 = new Uri("git", path2, "ref=HEAD");
  const git3 = new Uri("git", path3, "ref=HEAD");
  await writeFile(h.filePath, SJIS_JA);
  await writeFile(path2, SJIS_JA);
  await writeFile(path3, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.gitBlobs.set(git2.toString(), SJIS_JA);
  h.gitBlobs.set(git3.toString(), SJIS_JA);

  const g1 = h.doc(h.headUri, "utf8");
  const f1 = h.doc(h.fileUri, "utf8");
  const g2 = h.doc(git2, "utf8");
  const f2 = h.doc(file2, "utf8");
  const g3 = h.doc(git3, "utf8");
  const f3 = h.doc(file3, "utf8");

  const alignWithHint = h.runtime.alignActiveComparison as (hint?: unknown) => Promise<boolean>;
  // Fire three embedded git hints concurrently while the first is still awaiting byte reads
  await Promise.all([alignWithHint(h.headUri), alignWithHint(git2), alignWithHint(git3)]);

  assert.equal(g1.encoding, "shiftjis");
  assert.equal(f1.encoding, "shiftjis");
  assert.equal(g2.encoding, "shiftjis");
  assert.equal(f2.encoding, "shiftjis");
  assert.equal(g3.encoding, "shiftjis");
  assert.equal(f3.encoding, "shiftjis");
  assert.equal(h.commands.length, 0);
});

test("unruled Git comparison aligns BOM-less ASCII Git side with utf8bom working file", async (t) => {
  const h = await harness(t);
  await writeFile(
    h.filePath,
    Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("日本語\n")]),
  );
  h.gitBlobs.set(h.headUri.toString(), new TextEncoder().encode("ascii header\n"));
  const headDoc = h.doc(h.headUri, "utf8");
  const workingDoc = h.doc(h.fileUri, "utf8");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.equal(headDoc.encoding, "utf8bom");
  assert.equal(workingDoc.encoding, "utf8bom");
});

test("aligning a Git comparison does not steal focus back from a newly opened comparison", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const secondPath = path.join(h.root, "b.dat");
  await writeFile(secondPath, SJIS_JA);
  const secondFile = Uri.file(secondPath);
  const secondHead = new Uri("git", secondPath, "ref=HEAD");
  h.gitBlobs.set(secondHead.toString(), SJIS_JA);

  const firstHeadDoc = h.doc(h.headUri, "utf8");
  const firstFileDoc = h.doc(h.fileUri, "utf8");
  const secondHeadDoc = h.doc(secondHead, "utf8");
  const secondFileDoc = h.doc(secondFile, "shiftjis");

  let switchedToSecond = false;
  h.hooks.command = (args) => {
    if (args[0] === "vscode.diff" && args[1] instanceof Uri && args[2] instanceof Uri) {
      switchedToSecond = true;
      h.show(secondHead, secondFile);
      void h.align();
      h.show(args[1], args[2]);
    }
    return undefined;
  };

  h.show(h.headUri, h.fileUri);
  await h.align();
  if (!switchedToSecond) {
    h.show(secondHead, secondFile);
    await h.align();
  }

  assert.equal(firstHeadDoc.encoding, "shiftjis");
  assert.equal(firstFileDoc.encoding, "shiftjis");
  assert.equal(secondHeadDoc.encoding, "shiftjis");
  assert.equal(secondFileDoc.encoding, "shiftjis");
  const activeInput = h.vsc.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(activeInput instanceof TabInputTextDiff);
  assert.equal(activeInput.original.toString(), secondHead.toString());
  assert.equal(activeInput.modified.toString(), secondFile.toString());
  assert.deepEqual(h.commands, []);

  const h2 = await harness(t, { rule: "shiftjis" });
  const thirdPath = path.join(h2.root, "c.dat");
  await writeFile(thirdPath, SJIS_JA);
  const thirdFile = Uri.file(thirdPath);
  const thirdHead = new Uri("git", thirdPath, "ref=HEAD");
  const fourthPath = path.join(h2.root, "d.dat");
  await writeFile(fourthPath, SJIS_JA);
  const fourthFile = Uri.file(fourthPath);
  const fourthHead = new Uri("git", fourthPath, "ref=HEAD");
  h2.gitBlobs.set(thirdHead.toString(), SJIS_JA);
  h2.gitBlobs.set(fourthHead.toString(), SJIS_JA);
  const thirdHeadDoc = h2.doc(thirdHead, "utf8");
  const thirdFileDoc = h2.doc(thirdFile, "utf8");
  const fourthHeadDoc = h2.doc(fourthHead, "utf8");
  const fourthFileDoc = h2.doc(fourthFile, "shiftjis");

  let openCount = 0;
  h2.hooks.onOpen = () => {
    openCount += 1;
    if (openCount === 1) {
      h2.show(fourthHead, fourthFile);
      void h2.align();
    }
  };
  h2.show(thirdHead, thirdFile);
  await h2.align();

  assert.equal(thirdHeadDoc.encoding, "shiftjis");
  assert.equal(thirdFileDoc.encoding, "shiftjis");
  assert.equal(fourthHeadDoc.encoding, "shiftjis");
  assert.equal(fourthFileDoc.encoding, "shiftjis");
  const finalInput = h2.vsc.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(finalInput instanceof TabInputTextDiff);
  assert.equal(finalInput.original.toString(), fourthHead.toString());
  assert.equal(finalInput.modified.toString(), fourthFile.toString());
  assert.deepEqual(h2.commands, []);
});

test("aligning a single-side Git view does not steal focus back from a newly opened Git view", async (t) => {
  const h = await harness(t, { preview: true });
  const firstGit = new Uri("git", path.join(h.root, "deleted-a.dat"), "ref=HEAD");
  const secondGit = new Uri("git", path.join(h.root, "deleted-b.dat"), "ref=HEAD");
  h.gitBlobs.set(firstGit.toString(), SJIS_JA);
  h.gitBlobs.set(secondGit.toString(), SJIS_JA);
  const firstDoc = h.doc(firstGit, "utf8");
  const secondDoc = h.doc(secondGit, "utf8");

  let switchedToSecond = false;
  h.hooks.onShowDoc = (document) => {
    switchedToSecond = true;
    h.showSingle(secondGit);
    void h.align();
    h.showSingle(document.uri);
  };

  h.showSingle(firstGit);
  await h.align();
  if (!switchedToSecond) {
    h.showSingle(secondGit);
    await h.align();
  }

  assert.equal(firstDoc.encoding, "shiftjis");
  assert.equal(secondDoc.encoding, "shiftjis");
  const activeInput = h.vsc.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(activeInput instanceof TabInputText);
  assert.equal(activeInput.uri.toString(), secondGit.toString());
  assert.deepEqual(h.shownDocs, []);
});

test("Agents Window Changes view (unknown tab input) recovers mixed-encoding pairs, switches files, and reopens in place", async (t) => {
  const h = await harness(t);
  const utf8Path = path.join(h.root, "01-utf8.dat");
  const sjisPath = path.join(h.root, "02-sjis.dat");
  const eucPath = path.join(h.root, "03-eucjp.dat");
  const tiedPath = path.join(h.root, "04-tied.dat");
  const commitPath = path.join(h.root, "05-commit.dat");
  const virtualPath = path.join(h.root, "06-virtual.dat");

  await Promise.all([
    writeFile(utf8Path, UTF8_JA),
    writeFile(sjisPath, SJIS_JA),
    writeFile(eucPath, EUC_JA),
    writeFile(tiedPath, TIED_KANJI),
    writeFile(virtualPath, SJIS_JA),
  ]);

  const utf8File = Uri.file(utf8Path);
  const utf8Git = new Uri("git", utf8Path, JSON.stringify({ path: utf8Path, ref: "HEAD" }));
  const sjisFile = Uri.file(sjisPath);
  const sjisGitSuffixed = new Uri(
    "git",
    `${sjisPath}.git`,
    JSON.stringify({ path: sjisPath, ref: "" }),
  );
  const eucFile = Uri.file(eucPath);
  const eucGit = new Uri("git", eucPath, "ref=HEAD");
  const tiedFile = Uri.file(tiedPath);
  const tiedGit = new Uri("git", tiedPath, "ref=HEAD");
  const commitPrevGit = new Uri("git", commitPath, "ref=HEAD~1");
  const commitCurrGit = new Uri("git", commitPath, "ref=HEAD");
  const virtualOriginal = new Uri("chat-editing-snapshot-text-model", virtualPath, "session=1");
  const virtualFile = Uri.file(virtualPath);

  h.gitBlobs.set(utf8Git.toString(), UTF8_JA);
  h.gitBlobs.set(sjisGitSuffixed.toString(), SJIS_JA);
  h.gitBlobs.set(eucGit.toString(), EUC_JA);
  h.gitBlobs.set(tiedGit.toString(), TIED_KANJI);
  h.gitBlobs.set(commitPrevGit.toString(), new TextEncoder().encode("ascii header\n"));
  h.gitBlobs.set(commitCurrGit.toString(), SJIS_JA);

  const utf8GitDoc = h.doc(utf8Git, "utf8");
  const utf8FileDoc = h.doc(utf8File, "utf8");
  const sjisGitDoc = h.doc(sjisGitSuffixed, "utf8");
  const sjisFileDoc = h.doc(sjisFile, "utf8");
  const eucGitDoc = h.doc(eucGit, "utf8");
  const eucFileDoc = h.doc(eucFile, "utf8");
  const tiedGitDoc = h.doc(tiedGit, "utf8");
  const tiedFileDoc = h.doc(tiedFile, "utf8");
  const commitPrevDoc = h.doc(commitPrevGit, "utf8");
  const commitCurrDoc = h.doc(commitCurrGit, "utf8");
  const virtualOrigDoc = h.doc(virtualOriginal, "utf8");
  const virtualFileDoc = h.doc(virtualFile, "utf8");

  h.showUnknownTab(
    [
      utf8GitDoc,
      utf8FileDoc,
      sjisGitDoc,
      sjisFileDoc,
      eucGitDoc,
      eucFileDoc,
      tiedGitDoc,
      tiedFileDoc,
      commitPrevDoc,
      commitCurrDoc,
      virtualOrigDoc,
      virtualFileDoc,
    ],
    utf8FileDoc,
  );

  assert.equal(await h.align(), true);
  assert.equal(utf8GitDoc.encoding, "utf8");
  assert.equal(utf8FileDoc.encoding, "utf8");
  assert.equal(sjisGitDoc.encoding, "shiftjis");
  assert.equal(sjisFileDoc.encoding, "shiftjis");
  assert.equal(eucGitDoc.encoding, "eucjp");
  assert.equal(eucFileDoc.encoding, "eucjp");
  assert.equal(tiedGitDoc.encoding, "utf8");
  assert.equal(tiedFileDoc.encoding, "utf8");
  assert.equal(commitPrevDoc.encoding, "shiftjis");
  assert.equal(commitCurrDoc.encoding, "shiftjis");
  assert.equal(virtualOrigDoc.encoding, "utf8");
  assert.equal(virtualFileDoc.encoding, "shiftjis");
  assert.equal(h.opened.some((entry) => entry.uri.scheme === "chat-editing-snapshot-text-model"), false);

  h.updateStatus(utf8FileDoc);
  assert.match(String(h.status.text), /^\$\(warning\) 01-utf8\.dat · Left \(Git\): UTF-8 \/ Right \(Working\): UTF-8/);
  assert.match(String(h.status.text), /\+2 warnings · 3 encodings/);
  assert.ok(h.status.backgroundColor);
  assert.match(String(h.status.tooltip), /04-tied\.dat/);
  assert.match(String(h.status.tooltip), /02-sjis\.dat/);
  assert.match(String(h.status.tooltip), /03-eucjp\.dat/);

  h.picks.push(
    (items: Record<string, unknown>[]) => {
      const switcher = items.find((item) => item.action === "switchComparison");
      assert.ok(switcher);
      assert.match(String(switcher.label), /2 needing attention \/ 6 files/);
      return switcher;
    },
    (items: Record<string, unknown>[]) => {
      assert.equal(items.length, 6);
      assert.match(String(items[0]?.label), /\$\(warning\)/);
      return items.find((item) => String(item.label).includes("04-tied.dat"));
    },
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.action === "candidate" && item.encoding === "shiftjis"),
  );
  await h.inspect();
  assert.equal(tiedGitDoc.encoding, "shiftjis");
  assert.equal(tiedFileDoc.encoding, "shiftjis");
  assert.deepEqual(h.shownDocs, []);
  assert.deepEqual(h.commands, []);

  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.inspect(eucFile);
  assert.equal(eucGitDoc.encoding, "utf8");
  assert.equal(eucFileDoc.encoding, "utf8");
  assert.deepEqual(h.shownDocs, []);
  assert.deepEqual(h.commands, []);
});

test("known single-diff and webview tabs do not leak embedded comparisons when unfocused", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  const singleGitDoc = h.doc(h.headUri, "shiftjis");
  const singleFileDoc = h.doc(h.fileUri, "shiftjis");

  const sidePath = path.join(h.root, "side.dat");
  await writeFile(sidePath, EUC_JA);
  const sideFile = Uri.file(sidePath);
  const sideGit = new Uri("git", sidePath, "ref=HEAD");
  h.gitBlobs.set(sideGit.toString(), EUC_JA);
  const sideGitDoc = h.doc(sideGit, "eucjp");
  const sideFileDoc = h.doc(sideFile, "eucjp");

  h.setTabs(
    { input: new TabInputTextDiff(h.headUri, h.fileUri), label: "a.dat (Working Tree)", isPreview: false },
    [{ input: undefined, label: "Changes", isPreview: false }],
    [singleGitDoc, singleFileDoc, sideGitDoc, sideFileDoc],
    undefined,
  );
  assert.equal(h.runtime.activeComparisonDocuments().length, 2);
  h.updateStatus(singleFileDoc);
  assert.equal(h.status.text, "$(symbol-text) Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932");
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "switchComparison"), false);
    return undefined;
  });
  await h.inspect();

  h.setTabs(
    { input: { viewType: "workbench.webview" }, label: "Preview", isPreview: false },
    [{ input: undefined, label: "Changes", isPreview: false }],
    [sideGitDoc, sideFileDoc],
    undefined,
  );
  assert.equal(h.runtime.activeComparisonDocuments().length, 0);
  const shownBefore = h.shown.length;
  await h.inspect();
  assert.equal(h.shown.length, shownBefore);
});

test("modal multi-diff over background tabs resolves focused panes and modal title source URIs", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, UTF8_JA);
  h.gitBlobs.set(h.headUri.toString(), UTF8_JA);
  const bgGitDoc = h.doc(h.headUri, "utf8");
  const bgFileDoc = h.doc(h.fileUri, "utf8");

  const modal1Path = path.join(h.root, "modal-sjis.dat");
  const modal2Path = path.join(h.root, "modal-tied.dat");
  await writeFile(modal1Path, SJIS_JA);
  await writeFile(modal2Path, TIED_KANJI);
  const modal1File = Uri.file(modal1Path);
  const modal1Git = new Uri("git", `${modal1Path}.git`, JSON.stringify({ path: modal1Path, ref: "" }));
  const modal2File = Uri.file(modal2Path);
  const modal2Git = new Uri("git", `${modal2Path}.git`, JSON.stringify({ path: modal2Path, ref: "" }));
  h.gitBlobs.set(modal1Git.toString(), SJIS_JA);
  h.gitBlobs.set(modal2Git.toString(), TIED_KANJI);
  const modal1GitDoc = h.doc(modal1Git, "utf8");
  const modal1FileDoc = h.doc(modal1File, "utf8");
  const modal2GitDoc = h.doc(modal2Git, "utf8");
  const modal2FileDoc = h.doc(modal2File, "utf8");

  h.setTabs(
    { input: new TabInputTextDiff(h.headUri, h.fileUri), label: "a.dat (Working Tree)", isPreview: false },
    [],
    [bgGitDoc, bgFileDoc, modal1GitDoc, modal1FileDoc, modal2GitDoc, modal2FileDoc],
    modal1FileDoc,
  );
  assert.equal(h.runtime.activeComparisonDocuments().length, 4);
  assert.equal(await h.align(), true);
  assert.equal(modal1GitDoc.encoding, "shiftjis");
  assert.equal(modal1FileDoc.encoding, "shiftjis");
  h.updateStatus(modal1FileDoc);
  assert.equal(
    h.status.text,
    "$(warning) modal-sjis.dat · Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932 (+1 warning · 2 encodings)",
  );

  h.setTabs(
    { input: new TabInputText(h.fileUri), label: "a.dat", isPreview: false },
    [],
    [bgFileDoc, modal1GitDoc, modal1FileDoc, modal2GitDoc, modal2FileDoc],
    bgFileDoc,
  );
  const modalSourceUri = new Uri("changes-multi-diff-source", "/session/changes");
  h.picks.push(
    (items: Record<string, unknown>[]) => {
      const switcher = items.find((item) => item.action === "switchComparison");
      assert.ok(switcher);
      return switcher;
    },
    (items: Record<string, unknown>[]) => {
      assert.equal(items.length, 2);
      return items.find((item) => String(item.label).includes("modal-tied.dat"));
    },
    (items: Record<string, unknown>[]) => {
      assert.ok(items.some((item) => item.action === "switchComparison"));
      return items.find((item) => item.action === "candidate" && item.encoding === "shiftjis");
    },
  );
  await h.inspect(modalSourceUri);
  assert.match(String(h.shown[0]?.title), /^modal-sjis\.dat:/);
  assert.doesNotMatch(String(h.shown[0]?.title), /\.git:/);
  assert.equal(modal2GitDoc.encoding, "shiftjis");
  assert.equal(modal2FileDoc.encoding, "shiftjis");
});

test("multi-file diff beyond 64 entries keeps loaded files in status summary and switcher", async (t) => {
  const h = await harness(t);
  const pairs: Array<[Uri, Uri]> = [];
  for (let i = 0; i < 70; i += 1) {
    const unloadedPath = path.join(h.root, `unloaded-${String(i).padStart(2, "0")}.dat`);
    pairs.push([new Uri("git", unloadedPath, "ref=HEAD"), Uri.file(unloadedPath)]);
  }
  const late1Path = path.join(h.root, "late-sjis.dat");
  const late2Path = path.join(h.root, "late-tied.dat");
  await writeFile(late1Path, SJIS_JA);
  await writeFile(late2Path, TIED_KANJI);
  const late1File = Uri.file(late1Path);
  const late1Git = new Uri("git", late1Path, "ref=HEAD");
  const late2File = Uri.file(late2Path);
  const late2Git = new Uri("git", late2Path, "ref=HEAD");
  h.gitBlobs.set(late1Git.toString(), SJIS_JA);
  h.gitBlobs.set(late2Git.toString(), TIED_KANJI);
  const late1GitDoc = h.doc(late1Git, "utf8");
  const late1FileDoc = h.doc(late1File, "utf8");
  const late2GitDoc = h.doc(late2Git, "utf8");
  const late2FileDoc = h.doc(late2File, "utf8");
  pairs.push([late1Git, late1File], [late2Git, late2File]);

  h.showMultiDiff(pairs, late1File);
  h.vsc.window.visibleTextEditors = [
    { document: late1GitDoc },
    { document: late1FileDoc },
    { document: late2GitDoc },
    { document: late2FileDoc },
  ];
  assert.equal(await h.align(), true);
  assert.equal(late1GitDoc.encoding, "shiftjis");
  assert.equal(late1FileDoc.encoding, "shiftjis");
  assert.equal(h.runtime.activeComparisonDocuments().length, 4);

  h.updateStatus(late1FileDoc);
  assert.equal(
    h.status.text,
    "$(warning) late-sjis.dat · Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932 (+1 warning · 2 encodings)",
  );

  h.picks.push((items: Record<string, unknown>[]) => {
    const switcher = items.find((item) => item.action === "switchComparison");
    assert.ok(switcher);
    assert.match(String(switcher.label), /1 needing attention \/ 2 files/);
    return undefined;
  });
  await h.inspect();
});

test("unknown tab handles deleted single git view and commit-to-commit diff with separate working file tab", async (t) => {
  const h = await harness(t);
  const deletedPath = path.join(h.root, "deleted.dat");
  const deletedGit = new Uri("git", `${deletedPath}.git`, JSON.stringify({ path: deletedPath, ref: "HEAD" }));
  h.gitBlobs.set(deletedGit.toString(), SJIS_JA);
  const deletedGitDoc = h.doc(deletedGit, "utf8");

  const commitPath = path.join(h.root, "commit.dat");
  await writeFile(commitPath, UTF8_JA);
  const commitFile = Uri.file(commitPath);
  const commitPrev = new Uri("git", `${commitPath}.git`, JSON.stringify({ path: commitPath, ref: "HEAD~1" }));
  const commitCurr = new Uri("git", `${commitPath}.git`, JSON.stringify({ path: commitPath, ref: "HEAD" }));
  h.gitBlobs.set(commitPrev.toString(), EUC_JA);
  h.gitBlobs.set(commitCurr.toString(), EUC_JA);
  const commitFileDoc = h.doc(commitFile, "utf8");
  const commitPrevDoc = h.doc(commitPrev, "utf8");
  const commitCurrDoc = h.doc(commitCurr, "utf8");

  h.setTabs(
    { input: undefined, label: "Changes", isPreview: false },
    [{ input: new TabInputText(commitFile), label: "commit.dat", isPreview: false }],
    [commitFileDoc, commitPrevDoc, commitCurrDoc, deletedGitDoc],
    deletedGitDoc,
  );
  assert.equal(await h.align(), true);
  assert.equal(deletedGitDoc.encoding, "shiftjis");
  assert.equal(commitPrevDoc.encoding, "eucjp");
  assert.equal(commitCurrDoc.encoding, "eucjp");
  assert.equal(commitFileDoc.encoding, "utf8");

  h.updateStatus(deletedGitDoc);
  assert.equal(h.status.text, "$(symbol-text) Git: Shift JIS / CP932");

  h.picks.push(() => undefined);
  await h.inspect();
  assert.match(String(h.shown[0]?.title), /^deleted\.dat: Git: Shift JIS \/ CP932/);
  assert.doesNotMatch(String(h.shown[0]?.title), /\.git:/);
});

test("embedded and modal diffs still pair git and virtual snapshots for files already open in plain text tabs", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  const openGitDoc = h.doc(h.headUri, "utf8");
  const openFileDoc = h.doc(h.fileUri, "utf8");

  const snapPath = path.join(h.root, "snap.dat");
  await writeFile(snapPath, EUC_JA);
  const snapFile = Uri.file(snapPath);
  const snapVirtual = new Uri("chat-editing-snapshot-text-model", snapPath, "v=1");
  const snapVirtualDoc = h.doc(snapVirtual, "utf8");
  const snapFileDoc = h.doc(snapFile, "utf8");

  h.setTabs(
    { input: undefined, label: "Changes", isPreview: false },
    [
      { input: new TabInputText(h.fileUri), label: "a.dat", isPreview: false },
      { input: new TabInputText(snapFile), label: "snap.dat", isPreview: false },
    ],
    [openGitDoc, openFileDoc, snapVirtualDoc, snapFileDoc],
    openGitDoc,
  );
  assert.equal(await h.align(), true);
  assert.equal(openGitDoc.encoding, "shiftjis");
  assert.equal(openFileDoc.encoding, "shiftjis");
  assert.equal(snapVirtualDoc.encoding, "utf8");
  assert.equal(snapFileDoc.encoding, "eucjp");
  assert.equal(h.runtime.activeComparisonDocuments().length, 4);

  h.setTabs(
    { input: new TabInputText(h.fileUri), label: "a.dat", isPreview: false },
    [],
    [openGitDoc, openFileDoc],
    openFileDoc,
  );
  const modalSourceUri = new Uri("changes-multi-diff-source", "/session/changes");
  h.picks.push(() => undefined);
  await h.inspect(modalSourceUri);
  assert.match(String(h.shown[0]?.title), /^a\.dat: Left \(Git\): Shift JIS \/ CP932 \/ Right \(Working\): Shift JIS \/ CP932/);
});

test("pending embedded git hints are not dropped when another group has an active single diff", async (t) => {
  const h = await harness(t);
  await writeFile(h.filePath, SJIS_JA);
  h.gitBlobs.set(h.headUri.toString(), SJIS_JA);
  h.doc(h.headUri, "shiftjis");
  h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);

  const embeddedPath = path.join(h.root, "embedded.dat");
  await writeFile(embeddedPath, EUC_JA);
  const embeddedFile = Uri.file(embeddedPath);
  const embeddedGit = new Uri("git", embeddedPath, "ref=HEAD");
  h.gitBlobs.set(embeddedGit.toString(), EUC_JA);
  const embeddedGitDoc = h.doc(embeddedGit, "utf8");
  const embeddedFileDoc = h.doc(embeddedFile, "utf8");

  const alignWithHint = h.runtime.alignActiveComparison as (hint?: unknown) => Promise<boolean>;
  assert.equal(await alignWithHint(embeddedGit), true);
  assert.equal(embeddedGitDoc.encoding, "eucjp");
  assert.equal(embeddedFileDoc.encoding, "eucjp");
});

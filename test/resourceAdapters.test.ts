import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { loadModule } from "./support/loadModule.js";

test("resource rules preserve remote URI identity", () => {
  const remote = {
    scheme: "vscode-remote",
    authority: "ssh-remote+example",
    fsPath: "/workspace/a.txt",
    path: "/workspace/a.txt",
  };
  const rules = loadModule<{ fileUriForResource(uri: typeof remote): unknown }>("workspaceRules.ts", {
    "node:path": path,
    vscode: {
      Uri: {
        file: () => {
          throw new Error("remote URI must not become local");
        },
      },
    },
    "./rules.js": {},
    "./boundedGlob.js": {},
    "./l10n.js": { t: (s: string) => s },
  });
  assert.equal(rules.fileUriForResource(remote), remote);
});

test("fileUriForResource resolves JSON query path on git URIs with .git suffix", () => {
  const makeFileUri = (filePath: string) => ({
    scheme: "file",
    fsPath: filePath,
    path: filePath,
    query: "",
    fragment: "",
    with(change: { query?: string; fragment?: string }) {
      return { ...this, ...change };
    },
  });
  const rules = loadModule<{
    fileUriForResource(uri: { scheme: string; fsPath: string; path: string; query: string }): {
      scheme: string;
      fsPath: string;
    };
  }>("workspaceRules.ts", {
    "node:path": path,
    vscode: { Uri: { file: makeFileUri } },
    "./rules.js": {},
    "./boundedGlob.js": {},
    "./l10n.js": { t: (s: string) => s },
  });
  const quickDiffGitUri = {
    scheme: "git",
    fsPath: "/workspace/legacy.dat.git",
    path: "/workspace/legacy.dat.git",
    query: JSON.stringify({ path: "/workspace/legacy.dat", ref: "" }),
  };
  const resolved = rules.fileUriForResource(quickDiffGitUri);
  assert.equal(resolved.scheme, "file");
  assert.equal(resolved.fsPath, "/workspace/legacy.dat");

  const plainQueryGitUri = {
    scheme: "git",
    fsPath: "/workspace/legacy.dat",
    path: "/workspace/legacy.dat",
    query: "ref=HEAD",
  };
  assert.equal(rules.fileUriForResource(plainQueryGitUri).fsPath, "/workspace/legacy.dat");

  const windowsQueryGitUri = {
    scheme: "git",
    fsPath: "C:\\workspace\\legacy.dat.git",
    path: "/c:/workspace/legacy.dat.git",
    query: JSON.stringify({ path: "C:\\workspace\\legacy.dat", ref: "" }),
  };
  assert.equal(rules.fileUriForResource(windowsQueryGitUri).fsPath, "c:\\workspace\\legacy.dat");
});

test("conversion refresh only reloads an already-open clean document", async () => {
  const uri = { toString: () => "file:///work/a.txt" };
  const documents: Array<{ uri: typeof uri; isDirty: boolean }> = [];
  const calls: unknown[][] = [];
  const resources = loadModule<{ reopenCleanDocument(uri: unknown, encoding: string): Promise<void> }>(
    "conversionResources.ts",
    {
      "node:crypto": {},
      "./conversionCore.js": {},
      "./rules.js": { ISO2022JP_ENCODING: "iso2022jp" },
      vscode: {
        workspace: {
          textDocuments: documents,
          openTextDocument: async (...args: unknown[]) => {
            calls.push(args);
          },
        },
      },
    },
  );
  await resources.reopenCleanDocument(uri, "utf8");
  assert.equal(calls.length, 0);
  documents.push({ uri, isDirty: true });
  await resources.reopenCleanDocument(uri, "utf8");
  assert.equal(calls.length, 0);
  documents[0]!.isDirty = false;
  await resources.reopenCleanDocument(uri, "utf8");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![0], uri);
  assert.equal((calls[0]![1] as { encoding: string }).encoding, "utf8");

  // Source-only ISO-2022-JP falls back to utf8 so Undo reloads restored bytes cleanly
  await resources.reopenCleanDocument(uri, "iso2022jp");
  assert.equal(calls.length, 2);
  assert.equal((calls[1]![1] as { encoding: string }).encoding, "utf8");
});

test("Explorer badge setting gates rule badges cleanly across modes and preserves Git colors", () => {
  const settings = new Map<string, unknown>();
  let rules: Array<{ pattern: string; encoding: string }> = [
    { pattern: "*.txt", encoding: "shiftjis" },
  ];
  let matchedIndex = 0;
  let probeMatchIndex: number | undefined = undefined;
  const uri = {
    scheme: "file",
    fsPath: "/workspace/a.txt",
    toString: () => "file:///workspace/a.txt",
  };
  const decorations = loadModule<{
    EncodingDecorationProvider: new () => {
      provideFileDecoration(value: unknown): { badge: string; color?: unknown } | undefined;
    };
  }>("ruleDecorations.ts", {
    vscode: {
      ThemeColor: class {},
      EventEmitter: class {
        event = () => undefined;
        fire() {}
      },
      workspace: { getWorkspaceFolder: () => ({ name: "workspace", uri }) },
    },
    "./rules.js": {
      encodingInfo: (id: string) => ({ label: id, badge: "SJ" }),
      findFolderRegistration: () => undefined,
      findMatchingRule: (_rules: unknown, candidatePath: string) => {
        if (candidatePath.endsWith("__auto_encoding_probe__") && probeMatchIndex !== undefined) {
          return { rule: rules[probeMatchIndex]!, index: probeMatchIndex };
        }
        return undefined;
      },
    },
    "./l10n.js": { t: (s: string) => s },
    "./workspaceRules.js": {
      fileUriForResource: (value: unknown) => value,
      configurationFor: () => ({
        get: (key: string, defaultValue?: unknown) =>
          settings.has(key) ? settings.get(key) : defaultValue,
      }),
      resolveRule: () => ({
        folder: { name: "workspace" },
        relativePath: "a.txt",
        rule: rules[matchedIndex]!,
        index: matchedIndex,
      }),
      getRules: () => rules,
      relativePathFor: () => "a.txt",
      notifyConfigurationLimit: () => false,
    },
  });
  const provider = new decorations.EncodingDecorationProvider();

  // 1. Default ("boundaries"): extension glob (*.txt) differs from parent probe -> badge shown without color override
  const boundaryDecoration = provider.provideFileDecoration(uri);
  assert.equal(boundaryDecoration?.badge, "SJ");
  assert.equal("color" in (boundaryDecoration ?? {}), false);

  // 2. Inherited folder rule (same rule index on parent probe) is hidden in "boundaries" and shown in "all"
  rules = [{ pattern: "**/*", encoding: "shiftjis" }];
  matchedIndex = 0;
  probeMatchIndex = 0;
  assert.equal(provider.provideFileDecoration(uri), undefined);
  settings.set("explorerBadges", "all");
  assert.equal(provider.provideFileDecoration(uri)?.badge, "SJ");
  assert.equal(provider.provideFileDecoration(uri)?.color, undefined);

  // 3. Explicit "none" hides all badges
  settings.set("explorerBadges", "none");
  probeMatchIndex = undefined;
  assert.equal(provider.provideFileDecoration(uri), undefined);

  // 4. Invalid setting falls back to "boundaries"
  settings.set("explorerBadges", "invalid");
  assert.equal(provider.provideFileDecoration(uri)?.badge, "SJ");
});

test("reopening a comparison side preserves both URIs and labels their encodings", async () => {
  const uri = (value: string, scheme: string) => ({
    scheme,
    fsPath: value,
    toString: () => `${scheme}:${value}`,
  });
  const original = uri("/a.txt", "git");
  const modified = uri("/a.txt", "file");
  class Diff {
    constructor(
      public original: unknown,
      public modified: unknown,
    ) {}
  }
  const input = new Diff(original, modified);
  const documents = [
    { uri: original, encoding: "shiftjis", isDirty: false },
    { uri: modified, encoding: "utf8", isDirty: false },
  ];
  const calls: unknown[][] = [];
  const editor = loadModule<{
    reopenWithExpectedEncoding(document: unknown, match: unknown): Promise<void>;
    updateStatus(status: unknown, document: unknown): void;
    diagnosticFor(document: unknown): unknown;
  }>("editorEncoding.ts", {
    "node:path": path,
    "node:url": { URLSearchParams },
    "node:timers": { setTimeout, clearTimeout },
    "node:crypto": {},
    "./encodingProbe.js": {},
    "./candidatePreview.js": {
      rankDecodedCandidates: () => [],
      extractNonAsciiPreview: (text: string) => `L1: ${text}`,
    },
    "./scanCore.js": {
      classifyEncoding: async () => ({ kind: "match", detectedEncoding: "utf8bom" }),
      decodeIso2022JpStrict: () => undefined,
      isAsciiCompatibleEncoding: (encoding: string) => encoding !== "utf16le" && encoding !== "utf16be" && encoding !== "utf8bom",
    },
    "./conversionResources.js": {
      createWorkspaceCodec: () => ({
        decode: async () => "",
        encode: async () => new Uint8Array(),
      }),
    },
    "./fileLimits.js": {},
    "./stableResourceRead.js": {
      readStableResource: async () => ({ bytes: new Uint8Array([0xef, 0xbb, 0xbf]), mtime: 1, size: 3 }),
      resourceStillMatchesRead: async () => true,
    },
    "./workspaceRules.js": {
      resolveRule: () => ({ rule: { encoding: "utf8bom" } }),
      fileUriForResource: (value: unknown) => value,
      configurationFor: () => ({ get: (_key: string, fallback: unknown) => fallback }),
      getAutoDetectEncodings: () => ["shiftjis", "eucjp"],
      clearWorkspaceRuleCache: () => undefined,
    },
    "./rules.js": {
      encodingInfo: (id: string) => ({ label: id }),
      ENCODINGS: [],
      ISO2022JP_ENCODING: "iso2022jp",
      isLegacyMultibyteEncoding: () => false,
      isReopenableEncoding: () => true,
    },
    "./l10n.js": {
      t: (s: string, ...args: unknown[]) =>
        s.replace(/\{(\d+)\}/g, (m, i: string) => (args[Number(i)] === undefined ? m : String(args[Number(i)]))),
    },
    vscode: {
      TabInputTextDiff: Diff,
      workspace: {
        textDocuments: documents,
        decode: async () => "",
        encode: async () => new Uint8Array(),
        openTextDocument: async (selected: unknown, options: { encoding: string }) => {
          const doc = documents.find((entry) => entry.uri === selected)!;
          doc.encoding = options.encoding;
          return doc;
        },
      },
      window: {
        tabGroups: { activeTabGroup: { activeTab: { input } } },
        showTextDocument: () => {
          throw new Error("must keep comparison");
        },
        showErrorMessage: (error: string) => {
          throw new Error(error);
        },
      },
      commands: {
        executeCommand: async (...args: unknown[]) => {
          calls.push(args);
        },
      },
    },
  });
  await editor.reopenWithExpectedEncoding(documents[1], { rule: { encoding: "utf8bom" } });
  assert.equal(documents[0]?.encoding, "utf8bom");
  assert.equal(documents[1]?.encoding, "utf8bom");
  assert.deepEqual(calls, []);
  const status = { text: "", show() {}, hide() {} };
  editor.updateStatus(status, documents[1]);
  assert.match(status.text, /Left \(Git\): utf8bom \/ Right \(Working\): utf8bom/);
  assert.equal(editor.diagnosticFor(documents[0]), undefined);
});

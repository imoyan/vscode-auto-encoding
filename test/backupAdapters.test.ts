import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { loadModule } from "./support/loadModule.js";

test("malformed backup JSON is ignored as an invalid record", async () => {
  let bytes = Buffer.from('{"version":');
  const backup = loadModule<{ readBackupRecord(uri: unknown): Promise<unknown> }>("conversionBackup.ts", {
    "node:crypto": {},
    "node:path": path,
    vscode: {},
    "./conversionCore.js": {},
    "./localPathSafety.js": {},
    "./stableResourceRead.js": { readStableResource: async () => ({ bytes }) },
  });
  assert.equal(await backup.readBackupRecord({ scheme: "file" }), undefined);
  const valid = JSON.stringify({
    version: 1,
    originalUri: "CORRUPT",
    relativePath: "a",
    backupFile: "0.bin",
    originalHash: "a",
    convertedHash: "b",
    sourceEncoding: "utf8",
    targetEncoding: "utf8bom",
  });
  bytes = Buffer.concat([
    Buffer.from(valid.split("CORRUPT")[0]!),
    Buffer.from([0xff]),
    Buffer.from(valid.split("CORRUPT")[1]!),
  ]);
  assert.equal(await backup.readBackupRecord({ scheme: "file" }), undefined);
  // Missing required fields (e.g. legacy records without sizes/roots) must be rejected.
  bytes = Buffer.from(
    JSON.stringify({
      version: 1,
      originalUri: "file:///workspace/a.txt",
      relativePath: "a.txt",
      backupFile: "0.bin",
      originalHash: "a",
      convertedHash: "b",
      sourceEncoding: "utf8",
      targetEncoding: "utf8bom",
    }),
  );
  assert.equal(await backup.readBackupRecord({ scheme: "file" }), undefined);
});

test("undo retains recovery state, rejects replacements and clears read-only completed data", async () => {
  const uri = (fsPath: string) => ({ fsPath, scheme: "file", toString: () => fsPath });
  const state = new Map<string, unknown>([["last", "/storage/session"]]);
  let record = {
    version: 1,
    originalUri: "/workspace/a.txt",
    resolvedUri: "/workspace/a.txt",
    conversionRootUri: "/workspace",
    workspaceRootUri: "/workspace",
    relativePath: "a.txt",
    backupFile: "0.bin",
    originalHash: "original",
    convertedHash: "converted",
    originalSize: 8,
    convertedSize: 9,
    sourceEncoding: "utf8",
    targetEncoding: "utf8bom",
    recoveryRequired: false,
  };
  const freshRecord = record;
  let disk = "converted";
  let writes = 0;
  let removed = false;
  let held = false;
  let writable = true;
  let replacement = false;
  let rejectWrite = false;
  const prompts: string[] = [];
  const touched: unknown[] = [];
  const recovery = loadModule<{
    restoreLastConversion(
      context: unknown,
      changed: () => void,
      stored?: string,
      onFileTouched?: (uri: unknown) => void,
      backup?: { lastKey: string; protectedKey: string; label: string; protectSkipped: boolean },
    ): Promise<boolean>;
  }>("conversionRecovery.ts", {
    vscode: {
      Uri: {
        parse: uri,
        file: uri,
        joinPath: (base: { fsPath: string }, name: string) => uri(`${base.fsPath}/${name}`),
      },
      FileType: { File: 1 },
      workspace: {
        workspaceFolders: [{ uri: uri("/workspace") }],
        getWorkspaceFolder: () => ({ uri: uri("/workspace") }),
        fs: {
          readDirectory: async () => [["0.json", 1], ["0.bin", 1]],
        },
      },
      window: {
        showWarningMessage: async (message: string, _options: unknown, action: string) => {
          assert.equal(held, false, "confirmation must not hold a writable file");
          prompts.push(message);
          return action;
        },
        showInformationMessage() {},
        showErrorMessage() {},
      },
    },
    "./conversionCore.js": { conversionBackupReadLimit: () => 1024 },
    "./l10n.js": {
      t: (s: string, ...args: unknown[]) =>
        s.replace(/\{(\d+)\}/g, (m, i: string) => (args[Number(i)] === undefined ? m : String(args[Number(i)]))),
    },
    "./conversionBackup.js": {
      LAST_BACKUP_KEY: "last",
      PROTECTED_BACKUP_KEY: "protected",
      activeConversionState: (ctx: { workspaceState: unknown }) => ctx.workspaceState,
      isConversionBackupSession: () => true,
      readBackupRecord: async () => record,
      readBackupResource: async () => ({ bytes: Buffer.from("original") }),
      writeJsonAtomic: async (_uri: unknown, value: typeof record) => {
        record = value;
      },
      deleteStoredBackupSession: async () => {
        removed = true;
      },
    },
    "./conversionResources.js": {
      isDirty: () => false,
      hashBytes: (bytes: Uint8Array) => Buffer.from(bytes).toString(),
      reopenCleanDocument: async () => undefined,
    },
    "./pinnedLocalFile.js": {
      readPinnedLocalFile: async () => ({
        bytes: Buffer.from(disk),
        identity: "fixture",
        contentHash: disk,
      }),
      PinnedLocalFile: {
        open: async () => {
          if (!writable) return undefined;
          held = true;
          return {
            read: {
              bytes: Buffer.from(disk),
              identity: replacement ? "replacement" : "fixture",
              contentHash: disk,
            },
            isCurrent: async () => true,
            dispose: async () => {
              held = false;
            },
            writeConverted: async (bytes: Uint8Array) => {
              assert.equal(record.recoveryRequired, true);
              assert.equal(state.get("protected"), "/storage/session");
              if (rejectWrite) return false;
              writes++;
              if (writes === 1) {
                disk = "partial";
                throw new Error("disk full");
              }
              disk = Buffer.from(bytes).toString();
              return true;
            },
          };
        },
      },
    },
    "./localPathSafety.js": {
      resolveRealDirectory: async (value: string) => value,
      resolveRealPathWithin: async (_root: string, value: string) => value,
      resolveStandaloneRegularFile: async (value: string) => ({
        parentRealPath: path.dirname(value),
        fileRealPath: value,
      }),
    },
  });
  const context = {
    globalStorageUri: uri("/storage"),
    workspaceState: {
      get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => {
        state.set(key, value);
      },
    },
  };
  assert.equal(
    await recovery.restoreLastConversion(context, () => undefined, undefined, (u) => touched.push(u)),
    false,
  );
  assert.equal(disk, "partial");
  assert.equal(touched.length, 0);
  assert.equal(removed, false);
  assert.equal(
    await recovery.restoreLastConversion(context, () => undefined, undefined, (u) => touched.push(u)),
    true,
  );
  assert.equal(disk, "original");
  assert.equal(touched.length, 1);
  assert.equal(removed, true);
  assert.equal(state.get("protected"), undefined);
  assert.ok(prompts.some((message) => message.includes("Replace the current contents")));

  assert.equal("restored" in record && record.restored, true);
  record = freshRecord;
  writable = false;
  removed = false;
  state.set("last", "/storage/session");
  assert.equal(await recovery.restoreLastConversion(context, () => undefined), false);
  assert.equal(removed, true);
  assert.equal(state.get("last"), undefined);
  assert.equal(writes, 2);

  record = freshRecord;
  writable = true;
  replacement = true;
  disk = "converted";
  removed = false;
  state.set("last", "/storage/session");
  assert.equal(await recovery.restoreLastConversion(context, () => undefined), false);
  assert.equal(disk, "converted");
  assert.equal(writes, 2);
  assert.equal(removed, false);
  assert.equal(state.get("protected"), "/storage/session");
  assert.equal(held, false);

  replacement = false;
  rejectWrite = true;
  record = { ...record, recoveryRequired: false };
  state.delete("protected");
  assert.equal(
    await recovery.restoreLastConversion(
      context,
      () => undefined,
      "/storage/session",
      undefined,
      { lastKey: "last", protectedKey: "protected", label: "変換", protectSkipped: false },
    ),
    false,
  );
  assert.equal(record.recoveryRequired, false);
  assert.equal(state.get("protected"), undefined);
  assert.equal(disk, "converted");
  assert.equal(writes, 2);
  assert.equal(held, false);
});

test("file-backed UNC storage reaches filesystem containment checks", async () => {
  let checks = 0;
  const backup = loadModule<{ isConversionBackupSession(root: unknown, candidate: unknown): Promise<boolean> }>(
    "conversionBackup.ts",
    {
      "node:crypto": {},
      "node:path": path,
      vscode: { env: {} },
      "./conversionCore.js": {},
      "./stableResourceRead.js": {},
      "./localPathSafety.js": {
        isConversionBackupSessionPath: async () => {
          checks++;
          return true;
        },
      },
    },
  );
  const root = { scheme: "file", authority: "server", fsPath: "//server/share/storage" };
  const session = { ...root, fsPath: "//server/share/storage/conversion-backups/session" };
  assert.equal(await backup.isConversionBackupSession(root, session), true);
  assert.equal(checks, 1);
  assert.equal(await backup.isConversionBackupSession(root, { ...session, authority: "other" }), false);
  assert.equal(
    await backup.isConversionBackupSession(
      { ...root, scheme: "vscode-userdata" },
      { ...session, scheme: "vscode-userdata" },
    ),
    false,
  );
  assert.equal(checks, 1);
});

test("activeConversionState uses workspaceState when folders are open and isolates empty windows in globalState", async () => {
  let workspaceFolders: unknown[] | undefined = [{ name: "ws" }];
  let counter = 0;
  const backup = loadModule<{
    activeConversionState(context: unknown): {
      get(key: string): unknown;
      update(key: string, value: unknown): Promise<void>;
    };
  }>("conversionBackup.ts", {
    "node:crypto": {
      randomUUID: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    },
    "node:path": path,
    vscode: {
      workspace: {
        get workspaceFolders() {
          return workspaceFolders;
        },
      },
    },
    "./conversionCore.js": {},
    "./stableResourceRead.js": {},
    "./localPathSafety.js": {},
  });
  const makeMemento = () => {
    const map = new Map<string, unknown>();
    return {
      map,
      keys: () => [...map.keys()],
      get: (key: string) => map.get(key),
      update: async (key: string, value: unknown) => {
        if (value === undefined) map.delete(key);
        else map.set(key, value);
      },
    };
  };
  const wsStateA = makeMemento();
  const wsStateB = makeMemento();
  const sharedGlobalState = makeMemento();
  const ctxA = { workspaceState: wsStateA, globalState: sharedGlobalState };
  const ctxB = { workspaceState: wsStateB, globalState: sharedGlobalState };

  assert.equal(backup.activeConversionState(ctxA), wsStateA);

  workspaceFolders = [];
  const scopedA = backup.activeConversionState(ctxA);
  const scopedB = backup.activeConversionState(ctxB);
  // Same window returns stable Memento reference; two empty windows never clobber each other's keys
  assert.equal(backup.activeConversionState(ctxA), scopedA);
  await scopedA.update("autoEncoding.lastConversionBackup", "session-A");
  await scopedB.update("autoEncoding.lastConversionBackup", "session-B");
  assert.equal(scopedA.get("autoEncoding.lastConversionBackup"), "session-A");
  assert.equal(scopedB.get("autoEncoding.lastConversionBackup"), "session-B");

  // Reloading window A (new context object sharing wsStateA) preserves its emptyWindowId and Undo pointer
  const reloadedCtxA = { workspaceState: wsStateA, globalState: sharedGlobalState };
  assert.equal(
    backup.activeConversionState(reloadedCtxA).get("autoEncoding.lastConversionBackup"),
    "session-A",
  );
});

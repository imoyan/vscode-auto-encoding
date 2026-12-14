import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Uri, harness, LAST } from "./support/usabilityHarness.js";
import { installMultiEncodingCodec } from "./support/multiEncodingCodec.js";

test(
  "outside-workspace single-file conversion and Undo work in workspace and empty windows while rejecting leaf symlinks and folder operations",
  { skip: process.platform === "win32" ? "symlink permissions vary on Windows" : false },
  async (t) => {
    const h = await harness(t, { "in-ws.txt": "inside\n" });
    installMultiEncodingCodec(h);
    assert.equal(h.getSyncedKeys()?.length, 0);

    const externalRoot = await mkdtemp(path.join(tmpdir(), "outside-ws-conversion-"));
    t.after(() => rm(externalRoot, { recursive: true, force: true }));
    const realSubdir = path.join(externalRoot, "real-worktree");
    const symlinkedParent = path.join(externalRoot, "linked-worktree");
    await mkdir(realSubdir, { recursive: true });
    await symlink(realSubdir, symlinkedParent, "dir");

    const sjisBytes = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]);
    const jisBytes = Uint8Array.from([
      0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x38, 0x6c, 0x1b, 0x28, 0x42, 0x0a,
    ]);
    const extSjisPath = path.join(symlinkedParent, "ext-sjis.txt");
    const extJisPath = path.join(realSubdir, "ext-jis.txt");
    const leafSymlinkPath = path.join(realSubdir, "leaf-link.txt");
    await writeFile(extSjisPath, sjisBytes);
    await writeFile(extJisPath, jisBytes);
    await symlink(path.join(realSubdir, "ext-sjis.txt"), leafSymlinkPath);

    const extSjisUri = h.uri(extSjisPath);
    extSjisUri.fsPath = extSjisPath;
    extSjisUri.path = extSjisPath;
    const extJisUri = h.uri(extJisPath);
    extJisUri.fsPath = extJisPath;
    extJisUri.path = extJisPath;
    const leafSymlinkUri = h.uri(leafSymlinkPath);
    leafSymlinkUri.fsPath = leafSymlinkPath;
    leafSymlinkUri.path = leafSymlinkPath;
    const externalFolderUri = h.uri(realSubdir);
    externalFolderUri.fsPath = realSubdir;
    externalFolderUri.path = realSubdir;

    // 1. Leaf symlink outside workspace is rejected; folder conversion & rule setup outside workspace stay blocked.
    assert.equal(await h.command("convertFile", leafSymlinkUri, "utf8"), false);
    assert.equal(await h.command("convertFolder", externalFolderUri), false);
    assert.equal(await h.command("configureFile", extSjisUri), false);

    // 2. Outside-workspace file via symlinked parent converts + undoes in an open workspace window (stored in workspaceState).
    h.picks.push((items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    );
    assert.equal(await h.command("convertFile", extSjisUri), true);
    assert.equal(typeof h.state.get(LAST), "string");
    assert.equal(h.globalState.get(LAST), undefined);
    assert.deepEqual(
      new Uint8Array(await readFile(extSjisPath)),
      new TextEncoder().encode("日本語\n"),
    );
    h.confirmations.push("Undo");
    assert.equal(await h.command("undoLastConversion"), true);
    assert.deepEqual(new Uint8Array(await readFile(extSjisPath)), sjisBytes);
    assert.equal(h.state.get(LAST), undefined);

    // 3. Empty window (no workspaceFolders) converts ISO-2022-JP outside-workspace file and undoes via window-scoped globalState.
    h.workspace.workspaceFolders = [];
    h.foldersChanged();
    h.picks.push((items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    );
    assert.equal(await h.command("convertFile", extJisUri), true);
    const windowId = h.state.get("autoEncoding.emptyWindowId") as string;
    assert.equal(typeof windowId, "string");
    assert.equal(typeof h.globalState.get(`${LAST}:${windowId}`), "string");
    assert.deepEqual(
      new Uint8Array(await readFile(extJisPath)),
      new TextEncoder().encode("日本語\n"),
    );

    // Simulate a second concurrent empty window sharing globalState + globalStorageUri: it must NOT delete Window 1's backup!
    const otherEmptyWindowState = new Map<string, unknown>();
    const otherContext = {
      workspaceState: {
        get: (key: string) => otherEmptyWindowState.get(key),
        update: async (key: string, value: unknown) => {
          if (value === undefined) otherEmptyWindowState.delete(key);
          else otherEmptyWindowState.set(key, value);
        },
      },
      globalState: {
        keys: () => [...h.globalState.keys()],
        get: (key: string) => h.globalState.get(key),
        update: async (key: string, value: unknown) => {
          if (value === undefined) h.globalState.delete(key);
          else h.globalState.set(key, value);
        },
        setKeysForSync: () => undefined,
      },
      subscriptions: [] as Array<{ dispose(): void }>,
      extensionPath: process.cwd(),
      globalStorageUri: Uri.file(path.join(h.uri("storage").fsPath)),
    } as unknown as import("vscode").ExtensionContext;
    await writeFile(extSjisPath, sjisBytes);
    const secondManager = new h.runtime.ConversionManager(
      otherContext,
      () => undefined,
      () => h.workspace.getConfiguration() as unknown as import("vscode").WorkspaceConfiguration,
    );
    assert.equal(await secondManager.convertFile(extSjisUri as unknown as import("vscode").Uri, "utf8"), true);
    const secondWindowId = otherEmptyWindowState.get("autoEncoding.emptyWindowId") as string;
    assert.notEqual(secondWindowId, windowId);
    assert.equal(typeof h.globalState.get(`${LAST}:${windowId}`), "string");
    assert.equal(typeof h.globalState.get(`${LAST}:${secondWindowId}`), "string");

    // Window 1 undoes its own file without touching Window 2's file, and Window 2 undoes its own file cleanly
    h.confirmations.push("Undo");
    assert.equal(await h.command("undoLastConversion"), true);
    assert.deepEqual(new Uint8Array(await readFile(extJisPath)), jisBytes);
    assert.deepEqual(
      new Uint8Array(await readFile(extSjisPath)),
      new TextEncoder().encode("日本語\n"),
    );
    assert.equal(h.globalState.get(`${LAST}:${windowId}`), undefined);

    h.confirmations.push("Undo");
    assert.equal(await secondManager.undoLastConversion(), true);
    assert.deepEqual(new Uint8Array(await readFile(extSjisPath)), sjisBytes);
    assert.equal(h.globalState.get(`${LAST}:${secondWindowId}`), undefined);
  },
);

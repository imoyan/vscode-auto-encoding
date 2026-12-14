import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { EUC_JA, SJIS_JA } from "./support/encodingSamples.js";
import { harness, Uri } from "./support/gitComparisonHarness.js";

type Items = Record<string, unknown>[];
const local = (items: Items) => items.find((item) => item.action === "localSnapshot");
const backup = (items: Items) => items.find((item) => String(item.label).includes("backup file"));
const shiftJis = (items: Items) => items.find((item) => item.encoding === "shiftjis");

async function setup(t: TestContext) {
  const h = await harness(t, { rule: "shiftjis" });
  const uri = new Uri("chat-editing-snapshot-text-model", h.fileUri.path, "session=1");
  const snapshot = h.doc(uri);
  snapshot.getText = () => new TextDecoder().decode(SJIS_JA);
  const working = h.doc(h.fileUri);
  const copy = Uri.file(path.join(h.root, "previous.dat"));
  await writeFile(copy.fsPath, SJIS_JA);
  h.hooks.backup = copy;
  h.showMultiDiff([[uri, h.fileUri]]);
  return { h, snapshot, working, copy };
}

test("a chosen non-Git backup opens a Japanese candidate without changing unsaved work", async (t) => {
  const { h, working, copy } = await setup(t);
  working.isDirty = true;
  h.picks.push(local, backup, shiftJis);
  await h.inspect();
  assert.equal(h.hooks.preview, "日本語\n");
  assert.equal(h.commands[0]?.[0], "vscode.diff");
  assert.equal(h.commands[0]?.[2], h.fileUri);
  assert.equal(h.hooks.provider, undefined);
  assert.deepEqual(h.opened, []);
  assert.equal(working.isDirty, true);
  assert.deepEqual([...await readFile(copy.fsPath)], [...SJIS_JA]);
  assert.equal(await readFile(h.filePath, "utf8"), "saved\n");
});

test("an unrelated backup, cancelled picker or changed snapshot never opens a comparison", async (t) => {
  const { h, snapshot, copy } = await setup(t);
  await writeFile(copy.fsPath, "a different version");
  h.picks.push(local, backup);
  await h.inspect();
  await writeFile(copy.fsPath, SJIS_JA);
  h.picks.push(local, backup, undefined);
  await h.inspect();
  h.picks.push(local, backup, (items: Items) => {
    snapshot.version++;
    return shiftJis(items);
  });
  await h.inspect();
  assert.deepEqual(h.commands, []);
  assert.equal(h.hooks.preview, undefined);
});

test("only matching open local history entries can supply raw bytes", async (t) => {
  const { h, snapshot } = await setup(t);
  snapshot.getText = () => new TextDecoder().decode(EUC_JA);
  const history = new Uri("vscode-local-history", h.fileUri.path, "revision");
  h.doc(history);
  h.gitBlobs.set(history.toString(), EUC_JA);
  h.picks.push(local, (items: Items) => items.find((item) => String(item.label).includes("Local History")),
    (items: Items) => items.find((item) => item.encoding === "eucjp"));
  await h.inspect();
  assert.equal(h.hooks.preview, "日本語\n");
});

for (const enabled of [false, true]) {
  test(`inspected versions after an edit with retention = ${enabled}`, async (t) => {
    const { h, snapshot } = await setup(t);
    h.config.rememberSnapshotBytes = enabled;
    await writeFile(h.filePath, SJIS_JA);
    h.showSingle(h.fileUri);
    await h.inspect();
    await writeFile(h.filePath, "new\n");
    h.showMultiDiff([[snapshot.uri, h.fileUri]]);
    h.picks.push(local, (items: Items) => items.find((item) => String(item.label).startsWith("Remembered")), shiftJis);
    await h.inspect();
    assert.equal(h.hooks.preview, enabled ? "日本語\n" : undefined);
  });
}

test("disabling retention while choosing a copy blocks the preview", async (t) => {
  const { h, snapshot } = await setup(t);
  h.config.rememberSnapshotBytes = true;
  await writeFile(h.filePath, SJIS_JA);
  h.showSingle(h.fileUri);
  await h.inspect();
  h.showMultiDiff([[snapshot.uri, h.fileUri]]);
  h.picks.push(local, (items: Items) => {
    h.config.rememberSnapshotBytes = false;
    return items.find((item) => String(item.label).startsWith("Remembered"));
  }, shiftJis);
  await h.inspect();
  assert.equal(h.shown.at(-1)?.items.length, 2);
  assert.equal(h.hooks.preview, undefined);
});

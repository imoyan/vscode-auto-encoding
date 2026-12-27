import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { SJIS_JA, EUC_JA } from "./support/encodingSamples.js";
import {
  Uri,
  TabInputText,
  TabInputTextDiff,
  type Doc,
  harness,
} from "./support/gitComparisonHarness.js";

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

test("canceling a side picker keeps the diff focused and the next selection targets only the new file", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const original = h.doc(h.headUri, "shiftjis");
  const working = h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  const firstTab = h.vsc.window.tabGroups.activeTabGroup.activeTab;
  const pickWorking = (items: Record<string, unknown>[]) => {
    const actions = items.filter(({ action }) =>
      action === "choose" || action === "original" || action === "modified",
    );
    assert.deepEqual(Array.from(actions, ({ action }) => action), ["choose", "original", "modified"]);
    assert.equal(actions[0]?.description, "Both sides · keep diff view");
    return actions[2];
  };
  h.picks.push(pickWorking, undefined);
  await h.inspect();
  assert.equal(h.shown.length, 2);
  assert.ok(h.shown[1]?.items.some((item) => item.encoding === "eucjp"));
  assert.equal(h.vsc.window.tabGroups.activeTabGroup.activeTab, firstTab);
  assert.equal(h.vsc.window.activeTextEditor?.document, working);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.shownDocs, []);
  assert.deepEqual(h.commands, []);

  const nextPath = path.join(h.root, "next.dat");
  const nextGit = new Uri("git", nextPath, "ref=HEAD");
  const nextFile = Uri.file(nextPath);
  const nextOriginal = h.doc(nextGit, "shiftjis");
  h.doc(nextFile, "shiftjis");
  h.show(nextGit, nextFile);
  h.picks.push(pickWorking, (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "eucjp"));
  await h.inspect();
  assert.equal(h.shown.length, 4);
  assert.deepEqual(h.opened, [{ uri: nextFile, encoding: "eucjp" }]);
  assert.equal(original.encoding, "shiftjis");
  assert.equal(working.encoding, "shiftjis");
  assert.equal(nextOriginal.encoding, "shiftjis");
  assert.deepEqual(h.errors, []);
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

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { SJIS_JA, EUC_JA, TIED_KANJI, UTF8_JA } from "./support/encodingSamples.js";
import { Uri, TabInputText, TabInputTextDiff, harness } from "./support/gitComparisonHarness.js";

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

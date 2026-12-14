import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { SJIS_JA, EUC_JA, AMBIGUOUS_KANA, TIED_KANJI, UTF8_JA } from "./support/encodingSamples.js";
import { Uri, harness } from "./support/gitComparisonHarness.js";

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

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import {
  SJIS_JA,
  UNIDENTIFIABLE_LOSS,
  UTF8_WITH_REPLACEMENT,
  UTF8_CLEAN,
} from "./support/encodingSamples.js";
import { harness } from "./support/editorHarness.js";

test("warnOnSave protects against encoding-mismatched saves and newly introduced U+FFFD without spamming pre-existing valid UTF-8 U+FFFD", async (t) => {
  const h = await harness(t, {
    "has-fffd.md": UTF8_WITH_REPLACEMENT,
    "clean.md": UTF8_CLEAN,
    "loss.txt": UNIDENTIFIABLE_LOSS,
  });

  // 1. Pre-existing valid UTF-8 with 1 U+FFFD: editing unrelated lines does NOT warn
  const hasFffd = await h.openVisible("has-fffd.md", "utf8");
  await h.editDoc(hasFffd, "説明: \uFFFD\n追記: ok\n");
  await h.saveDoc(hasFffd);
  assert.deepEqual(h.errors, []);

  // Adding a second U+FFFD DOES trigger save warning
  await h.editDoc(hasFffd, "説明: \uFFFD\n追記: \uFFFD\n");
  await h.saveDoc(hasFffd);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^Save warning: has-fffd\.md contains replacement characters/);

  // 2. Clean UTF-8 file where U+FFFD is introduced during editing triggers save warning
  h.errors.length = 0;
  const clean = await h.openVisible("clean.md", "utf8");
  await h.editDoc(clean, "説明: broken \uFFFD\n");
  await h.saveDoc(clean);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^Save warning: clean\.md contains replacement characters/);

  // 3. Mismatched / decodeLoss file saved without fixing encoding triggers save warning even when edited text has no U+FFFD
  h.errors.length = 0;
  h.warningResponses.push(undefined);
  const loss = await h.openVisible("loss.txt", "utf8");
  await h.editDoc(loss, "cafe without replacement\n");
  await h.saveDoc(loss);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^Save warning: Saving loss\.txt while it could not be decoded without loss in UTF-8/);
});

test("background opens never inspect, auto-reopen, toast, or create diagnostics for ruled or unruled files, while resolving existing diagnostics when saved or reconfigured in background", async (t) => {
  const h = await harness(t, { "ruled-bg.txt": SJIS_JA, "unruled-bg.txt": SJIS_JA, "resolved.txt": SJIS_JA });
  h.config.set("rules", [{ pattern: "ruled-bg.txt", encoding: "shiftjis" }, { pattern: "resolved.txt", encoding: "shiftjis" }]);
  h.config.set("autoReopen", true);
  let decodeCalls = 0;
  h.setDecodeOverride(async (bytes, opts, fallback) => {
    decodeCalls += 1;
    return fallback(bytes, opts);
  });

  const ruledBg = await h.openBackground("ruled-bg.txt", "utf8");
  assert.equal(ruledBg.encoding, "utf8");
  assert.equal(h.reopenedCalls.length, 0);
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.diagnosticsFor("ruled-bg.txt"), []);
  assert.equal(decodeCalls, 0);

  h.config.set("autoReopen", false);
  await h.fireConfigChange();
  const unruledBg = await h.openBackground("unruled-bg.txt", "utf8");
  assert.equal(unruledBg.encoding, "utf8");
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.diagnosticsFor("ruled-bg.txt"), []);
  assert.deepEqual(h.diagnosticsFor("unruled-bg.txt"), []);
  assert.equal(decodeCalls, 0);

  // Open resolved.txt visibly so a diagnostic is created, then hide it and resolve via configuration / save
  h.warningResponses.push(undefined);
  const resolved = await h.openVisible("resolved.txt", "utf8", () => h.warnings.length === 1);
  assert.equal(h.diagnosticsFor("resolved.txt").length, 1);
  await h.hideEditors();

  h.warnings.length = 0;
  decodeCalls = 0;
  h.config.set("rules", [{ pattern: "ruled-bg.txt", encoding: "shiftjis" }, { pattern: "resolved.txt", encoding: "utf8" }]);
  await h.fireConfigChange();
  assert.deepEqual(h.diagnosticsFor("resolved.txt"), []);
  assert.deepEqual(h.diagnosticsFor("ruled-bg.txt"), []);
  assert.equal(h.warnings.length, 0);
  assert.equal(decodeCalls, 0);

  // Background save of a previously-visible diagnosed file clears its resolved diagnostic without disk inspection
  h.config.set("rules", [{ pattern: "resolved.txt", encoding: "utf8" }]);
  h.warningResponses.push(undefined);
  await h.showExistingInEditor(resolved, () => h.diagnosticsFor("resolved.txt").length === 1 && h.warnings.length === 1);
  await h.hideEditors();
  h.warnings.length = 0;
  decodeCalls = 0;
  await h.editDoc(resolved, "説明: ok\n");
  await h.saveDoc(resolved, UTF8_CLEAN);
  assert.deepEqual(h.diagnosticsFor("resolved.txt"), []);
  assert.equal(h.warnings.length, 0);
  assert.equal(decodeCalls, 0);
});

test("open warnings are deduplicated per file until that document closes", async (t) => {
  const h = await harness(t, { "first.txt": SJIS_JA, "second.txt": SJIS_JA });
  h.config.set("autoReopen", false);
  const first = await h.openVisible("first.txt", "utf8", () => h.warnings.length === 1);
  await h.fireFileChange("first.txt");
  assert.equal(h.warnings.length, 1);
  const second = await h.openVisible("second.txt", "utf8", () => h.warnings.length === 2);
  await h.closeDoc(first);
  await h.showExistingInEditor(second);
  assert.equal(h.warnings.length, 2);
  await h.openVisible("first.txt", "utf8", () => h.warnings.length === 3);
  assert.equal(h.warnings.length, 3);
});

test("delayed fileChange after save preserves baseline, avoids duplicate warning toasts, and re-inspects external changes", async (t) => {
  const h = await harness(t, { "has-fffd.md": UTF8_WITH_REPLACEMENT, "watch.txt": SJIS_JA });

  // 1. After saving with delayed fileChange, baseline stays intact and unrelated edits do not falsely warn
  const hasFffd = await h.openVisible("has-fffd.md", "utf8");
  await h.editDoc(hasFffd, "説明: \uFFFD\n追記: 1\n");
  await h.saveDoc(hasFffd); // fires save + fileChange
  await h.waitFor(() => h.currentInspection(hasFffd)?.status === "ok", "re-inspected after save");
  assert.equal(h.currentInspection(hasFffd)?.status, "ok");
  assert.equal(h.currentInspection(hasFffd)?.initialHadReplacementCharacter, true);
  assert.equal(h.currentInspection(hasFffd)?.initialReplacementCharacterCount, 1);
  assert.deepEqual(h.errors, []);

  await h.editDoc(hasFffd, "説明: \uFFFD\n追記: 2\n");
  await h.saveDoc(hasFffd);
  assert.deepEqual(h.errors, []);

  // 2. Unresolved mismatch after save + delayed fileChange does NOT re-toast the same warningKey
  h.config.set("autoReopen", false);
  h.warningResponses.push(undefined);
  const watchDoc = await h.openVisible("watch.txt", "utf8", () => h.warnings.length === 1);
  assert.equal(h.warnings.length, 1);
  await h.editDoc(watchDoc, "edited");
  await h.saveDoc(watchDoc, SJIS_JA); // mock keeps SJIS bytes on disk -> same warningKey
  await h.waitFor(() => h.currentInspection(watchDoc)?.status === "detectedMismatch", "re-inspected watch.txt after save");
  assert.equal(h.warnings.length, 1);
  assert.equal(h.currentInspection(watchDoc)?.status, "detectedMismatch");

  // 3. External fileChange fixing disk bytes clears warning/diagnostic and hides status under default "relevant" visibility
  h.files["watch.txt"] = UTF8_CLEAN;
  await writeFile(watchDoc.uri.fsPath, UTF8_CLEAN);
  await h.fireFileChange("watch.txt");
  await h.waitFor(() => h.currentInspection(watchDoc)?.status === "ok" && h.diagnosticsFor("watch.txt").length === 0, "external fix cleared");
  assert.equal(h.status.visible, false);
  assert.equal(h.status.backgroundColor, undefined);
});

test("onDidChangeWorkspaceFolders keeps dirty baselines and re-evaluates open documents", async (t) => {
  const h = await harness(t, { "has-fffd.md": UTF8_WITH_REPLACEMENT, "clean-sjis.txt": SJIS_JA });
  h.config.set("autoReopen", false);
  const dirtyDoc = await h.openVisible("has-fffd.md", "utf8");
  await h.editDoc(dirtyDoc, "説明: \uFFFD\n編集: yes\n");

  const sjisBg = await h.openBackground("clean-sjis.txt", "utf8");
  h.warningResponses.push(undefined);
  await h.showExistingInEditor(sjisBg, () => h.warnings.length === 1);
  assert.equal(h.diagnosticsFor("clean-sjis.txt").length, 1);

  // Trigger workspace folder update while dirtyDoc is dirty and clean-sjis.txt is clean & visible
  h.warnings.length = 0;
  h.warningResponses.push(undefined);
  await h.fireWorkspaceFoldersChange([h.folder]);
  await h.waitFor(() => h.warnings.length === 1, "re-evaluated clean-sjis.txt after workspaceFolders change");
  assert.equal(h.currentInspection(dirtyDoc)?.initialHadReplacementCharacter, true);
  assert.equal(h.warnings.length, 1); // re-evaluated clean-sjis.txt because warned.clear() ran

  // Saving dirtyDoc after folder change still preserves its baseline (no false U+FFFD warning)
  await h.saveDoc(dirtyDoc);
  assert.deepEqual(h.errors, []);

  // Removing the workspace folder clears diagnostics on open documents
  await h.fireWorkspaceFoldersChange([]);
  await h.waitFor(
    () => h.diagnosticsFor("clean-sjis.txt").length === 0,
    "workspace removal cleared the Shift JIS diagnostic",
  );
  assert.deepEqual(h.diagnosticsFor("clean-sjis.txt"), []);
});

test("closing a git: document never clears the working file: inspection baseline", async (t) => {
  const h = await harness(t, { "notes.md": UTF8_WITH_REPLACEMENT });
  const fileDoc = await h.openVisible("notes.md", "utf8");
  await h.editDoc(fileDoc, "説明: \uFFFD\n編集中\n");

  const gitUri = fileDoc.uri.with({ scheme: "git", query: "ref=HEAD" });
  const gitDoc = await h.openBackground("notes.md", "utf8", gitUri, "old");
  await h.closeDoc(gitDoc);

  const preserved = h.currentInspection(fileDoc);
  assert.equal(preserved?.status, "ok");
  assert.equal(preserved?.initialHadReplacementCharacter, true);
  assert.equal(preserved?.initialReplacementCharacterCount, 1);

  await h.saveDoc(fileDoc);
  assert.deepEqual(h.errors, []);
});

test("epoch protection retains initial disk baseline when editing begins before initial inspection completes", async (t) => {
  const h = await harness(t, { "race.md": UTF8_WITH_REPLACEMENT });
  let releaseDecode!: () => void;
  const decodeGate = new Promise<void>((resolve) => { releaseDecode = resolve; });
  h.setDecodeOverride(async (bytes, opts, fallback) => {
    await decodeGate;
    return fallback(bytes, opts);
  });

  const doc = h.openVisibleWithoutWait("race.md", "utf8");
  await h.settle(15);
  // User starts editing before initial inspectFileDocument completes
  await h.editDoc(doc, "説明: \uFFFD\n追記: edited\n");
  releaseDecode();
  await h.waitFor(() => h.currentInspection(doc) !== undefined, "baseline stored despite early edit");

  assert.equal(h.currentInspection(doc)?.initialHadReplacementCharacter, true);
  assert.equal(h.currentInspection(doc)?.initialReplacementCharacterCount, 1);
  await h.saveDoc(doc);
  assert.deepEqual(h.errors, []);
});

test("onWillSaveTextDocument matches readResourceBytes byte limit for multibyte documents", async (t) => {
  const multibyte = new TextEncoder().encode("あ".repeat(400) + "\uFFFD\n"); // 402 chars, > 1024 UTF-8 bytes
  const h = await harness(t, { "multibyte.md": multibyte });
  h.config.set("maxFileSizeKB", 1);
  h.config.set("statusBarVisibility", "always");

  const doc = await h.openVisible("multibyte.md", "utf8", () => h.status.text === "$(symbol-text) UTF-8");
  assert.equal(h.currentInspection(doc), undefined);

  await h.editDoc(doc, "あ".repeat(400) + "\uFFFD\n");
  await h.saveDoc(doc, multibyte);
  assert.deepEqual(h.errors, []);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SJIS_JA,
  SJIS_GREETING,
  AMBIGUOUS_KANA,
  TIED_KANJI,
  WIN1252_CAFE,
  WIN1252_FRENCH,
  UNIDENTIFIABLE_LOSS,
  GB18030_ONLY,
  ISO2022JP_JA,
  WIN1252_AA,
  WIN1252_AE,
} from "./support/encodingSamples.js";
import { harness } from "./support/editorHarness.js";

test("candidate decoding strips only the requested UTF-8 BOM and skips failed codecs in order", async (t) => {
  const h = await harness(t, {});
  const calls: string[] = [];
  h.setDecodeOverride(async (bytes, { encoding }) => {
    calls.push(encoding);
    if (encoding === "shiftjis") throw new Error("decode failed");
    return Buffer.from(bytes).toString("hex");
  });
  const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 65);
  const decoded = await h.runtime.decodeCandidates(bytes, ["UTF8BOM", "shiftjis", "utf8"]);
  assert.deepEqual(calls, ["utf8", "shiftjis", "utf8"]);
  assert.deepEqual(Array.from(decoded, ({ encoding, text }) => [encoding, text]), [
    ["UTF8BOM", "41"],
    ["utf8", "efbbbf41"],
  ]);
  const empty = await h.runtime.decodeCandidates(bytes.subarray(0, 3), ["utf8bom"]);
  assert.equal(empty[0]?.text, "");
  const plain = await h.runtime.decodeCandidates(bytes.subarray(3), ["utf8bom"]);
  assert.equal(plain[0]?.text, "41");
});

test("when autoReopen=false, unconfigured unambiguous Shift JIS shows warning, diagnostics, and 1-button reopen on visible open", async (t) => {
  const h = await harness(t, { "legacy.txt": SJIS_JA });
  h.config.set("autoReopen", false);
  h.warningResponses.push("Reopen as Shift JIS / CP932");
  const doc = await h.openVisible("legacy.txt", "utf8", (d) => d.encoding === "shiftjis" && h.status.backgroundColor === undefined && h.diagnosticsFor("legacy.txt").length === 0);

  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Reopen as Shift JIS / CP932"]);
  assert.match(h.warnings[0]!.message, /legacy\.txt.*UTF-8.*Shift JIS \/ CP932/);
  assert.equal(doc.encoding, "shiftjis");
  assert.equal(h.status.text, "$(symbol-text) Shift JIS / CP932");
  assert.equal(h.status.backgroundColor, undefined);
  assert.deepEqual(h.diagnosticsFor("legacy.txt"), []);

  // Leaving warning unanswered keeps warning status and diagnostic
  const h2 = await harness(t, { "legacy2.txt": SJIS_JA });
  h2.config.set("autoReopen", false);
  h2.warningResponses.push(undefined);
  await h2.openVisible("legacy2.txt", "utf8", () => h2.warnings.length === 1);
  assert.equal(h2.status.text, "$(warning) Open: UTF-8 / Detected: Shift JIS / CP932 (no rule)");
  assert.ok(h2.status.backgroundColor);
  assert.equal(h2.diagnosticsFor("legacy2.txt").length, 1);
  assert.match(h2.diagnosticsFor("legacy2.txt")[0]!.message, /Shift JIS \/ CP932/);
});

test("default autoReopen=true reopens unambiguous and clearly likely files while keeping close ties conservative", async (t) => {
  const h = await harness(t, {
    "sjis.txt": SJIS_JA,
    "likely-euc.txt": AMBIGUOUS_KANA,
    "tied.txt": TIED_KANJI,
  });

  const sjis = await h.openVisible(
    "sjis.txt",
    "utf8",
    (d) => d.encoding === "shiftjis" && h.status.text === "$(symbol-text) Shift JIS / CP932" && h.status.backgroundColor === undefined,
  );
  assert.equal(sjis.encoding, "shiftjis");
  assert.equal(h.warnings.length, 0);
  assert.equal(h.status.text, "$(symbol-text) Shift JIS / CP932");

  // Overwhelming natural-text margin (あいう vs halfwidth katakana punct) auto-reopens cleanly and keeps 1-click manual switch
  const likelyEuc = await h.openVisible(
    "likely-euc.txt",
    "utf8",
    (d) => d.encoding === "eucjp" && h.status.text === "$(symbol-text) EUC-JP" && h.status.backgroundColor === undefined,
  );
  assert.equal(likelyEuc.encoding, "eucjp");
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.diagnosticsFor("likely-euc.txt"), []);

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.action === "candidate" && item.encoding === "shiftjis"),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(() => likelyEuc.encoding === "shiftjis", "switched estimated file manually via 1-click candidate");
  assert.equal(likelyEuc.encoding, "shiftjis");

  // Genuine tie (琲琲 vs 琥琥) does NOT guess — surfaces candidate warning for 1-click selection
  const tied = await h.openVisible("tied.txt", "utf8", () => h.status.text === "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.warnings.length, 0);
  assert.equal(tied.encoding, "utf8");
  assert.equal(h.diagnosticsFor("tied.txt").length, 1);

  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "candidate" && item.encoding === "eucjp"));
  await h.command("inspectActiveFile");
  await h.waitFor(() => tied.encoding === "eucjp" && h.diagnosticsFor("tied.txt").length === 0, "reopened tied file via status bar");
  assert.equal(tied.encoding, "eucjp");
  assert.deepEqual(h.diagnosticsFor("tied.txt"), []);
});

test("unidentifiable decode loss (opt-in GB18030 opened as UTF-8) warns and clears after reopening as GB18030", async (t) => {
  const h = await harness(t, { "gb18030.txt": GB18030_ONLY });
  h.warningResponses.push("Inspect and Reopen");
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "gb18030"),
  );
  const doc = await h.openVisible("gb18030.txt", "utf8", (d) => d.encoding === "gb18030" && h.status.backgroundColor === undefined && h.diagnosticsFor("gb18030.txt").length === 0);

  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Inspect and Reopen"]);
  assert.match(h.shownPicks[0]!.title!, /Could not decode without loss/);
  assert.equal(doc.encoding, "gb18030");
  assert.equal(h.status.backgroundColor, undefined);
  assert.deepEqual(h.diagnosticsFor("gb18030.txt"), []);

  // Without reopening, status bar and diagnostic retain decode-loss warning
  const h2 = await harness(t, { "european2.txt": UNIDENTIFIABLE_LOSS });
  h2.warningResponses.push(undefined);
  await h2.openVisible("european2.txt", "utf8", () => h2.warnings.length === 1);
  assert.equal(h2.status.text, "$(warning) Open: UTF-8 (decode loss · no rule)");
  assert.ok(h2.status.backgroundColor);
  assert.equal(h2.diagnosticsFor("european2.txt").length, 1);
});

test("manual reopen on an unconfigured file is never overwritten by autoReopen", async (t) => {
  const h = await harness(t, { "sjis.txt": SJIS_JA });
  h.config.set("autoReopen", true);
  const doc = await h.openVisible("sjis.txt", "utf8", (d) => d.encoding === "shiftjis");
  assert.equal(doc.encoding, "shiftjis");

  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.runtime.inspectActiveFile();
  await h.waitFor(() => doc.encoding === "utf8", "manual reopen as utf8");

  h.warnings.length = 0;
  await h.showExistingInEditor(doc);
  assert.equal(doc.encoding, "utf8");
  assert.equal(h.warnings.length, 0);
});

test("background document opens stay quiet while visible excluded files are still inspected", async (t) => {
  const h = await harness(t, { "bg.txt": SJIS_JA, "dist/excluded.txt": SJIS_JA });
  h.config.set("autoReopen", true);

  const bg = await h.openBackground("bg.txt", "utf8");
  assert.equal(bg.encoding, "utf8");
  assert.equal(h.reopenedCalls.length, 0);
  assert.equal(h.warnings.length, 0);

  await h.showExistingInEditor(bg, () => bg.encoding === "shiftjis");
  assert.equal(bg.encoding, "shiftjis");

  h.config.set("autoReopen", false);
  h.warningResponses.push(undefined);
  await h.openVisible("dist/excluded.txt", "utf8", () => h.warnings.length === 1);
  assert.equal(h.warnings.length, 1);
  assert.equal(h.diagnosticsFor("dist/excluded.txt").length, 1);
});

test("ISO-2022-JP file skips autoReopen, notifies with conversion action, and surfaces convert-first QuickPick", async (t) => {
  const h = await harness(t, { "jis.txt": ISO2022JP_JA });
  h.warningResponses.push(undefined);

  const doc = await h.openVisible("jis.txt", "utf8", () => h.warnings.length === 1);
  assert.equal(doc.encoding, "utf8");
  assert.equal(h.reopenedCalls.length, 0);
  assert.deepEqual(h.warnings[0]!.buttons, ["Convert to UTF-8, etc. and Save"]);
  assert.match(h.warnings[0]!.message, /ISO-2022-JP \(JIS\)/);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Detected: ISO-2022-JP (JIS) (convertible)");

  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items[0]?.action, "convertFile");
    assert.match(String(items[0]?.label), /Convert and Save from ISO-2022-JP \(JIS\) to UTF-8/);
    assert.equal(items[0]?.detail, "L1: 日本語");
    assert.equal(items.some((item) => item.action === "expected"), false);
    return undefined;
  });
  await h.command("inspectActiveFile");
});

test("Windows-1252/ISO-8859-1 ambiguous café bytes surface candidateMismatch without toast", async (t) => {
  const h = await harness(t, { "cafe.txt": WIN1252_CAFE });
  const doc = await h.openVisible("cafe.txt", "utf8", () => h.status.text === "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.warnings.length, 0);
  assert.deepEqual([...(h.currentInspection(doc)?.candidates ?? [])], ["windows1252", "iso88591"]);
});

test("manual reopen to a round-trippable single-byte encoding clears warnings even if bytes overlap Shift JIS or EUC-JP", async (t) => {
  const h = await harness(t, {
    "overlap-sjis.txt": WIN1252_AA,
    "overlap-both.txt": WIN1252_AE,
    "non-roundtrip.txt": SJIS_JA,
  });
  h.config.set("autoReopen", false);

  // Initial UTF-8 opens still flag overlapping bytes so autoGuessEncoding issues are detected
  h.warningResponses.push(undefined);
  const docAa = await h.openVisible("overlap-sjis.txt", "utf8", () => h.warnings.length === 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Reopen as Shift JIS / CP932"]);
  assert.equal(h.diagnosticsFor("overlap-sjis.txt").length, 1);

  // Even if VS Code fires a close event during openTextDocument encoding switch, manual override survives
  h.setOpenDocumentOverride(async (uri, opts, fallback) => {
    const existing = h.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (existing && opts?.encoding === "windows1252") {
      h.events.get("close")!.fire(existing);
    }
    return fallback(uri, opts);
  });

  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "windows1252"),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(() => docAa.encoding === "windows1252" && h.currentInspection(docAa)?.status === "ok", "reopened AA as windows1252");
  assert.equal(h.status.backgroundColor, undefined);
  assert.deepEqual(h.diagnosticsFor("overlap-sjis.txt"), []);
  assert.equal(h.runtime.isManualEncodingOverride(docAa.uri as unknown as import("vscode").Uri), true);

  await h.editDoc(docAa, "àa!\n");
  await h.saveDoc(docAa);
  assert.deepEqual(h.errors, []);

  // Same for bytes valid in both Shift JIS and EUC-JP (WIN1252_AE)
  h.warnings.length = 0;
  const docAe = await h.openVisible("overlap-both.txt", "utf8", () => h.status.text === "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.warnings.length, 0);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "windows1252"),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(() => docAe.encoding === "windows1252" && h.currentInspection(docAe)?.status === "ok", "reopened AE as windows1252");
  assert.deepEqual(h.diagnosticsFor("overlap-both.txt"), []);

  // Reopening manually into a non-round-trippable encoding (Shift JIS file opened manually as UTF-8) keeps warnings
  h.warnings.length = 0;
  h.warningResponses.push("Reopen as Shift JIS / CP932");
  const docSjis = await h.openVisible("non-roundtrip.txt", "utf8", (d) => d.encoding === "shiftjis");
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(() => docSjis.encoding === "utf8", "reopened SJIS manually as utf8");
  assert.notEqual(h.currentInspection(docSjis)?.status, "ok");
  assert.equal(h.diagnosticsFor("non-roundtrip.txt").length, 1);
});

test("likely CJK rule confirmation with gb18030 enabled, identical-text Western auto-reopen, and clean close disposal", async (t) => {
  const h = await harness(t, {
    "legacy/ruled.txt": SJIS_GREETING,
    "french.txt": WIN1252_FRENCH,
  });
  h.config.set("autoDetectEncodings", ["shiftjis", "eucjp", "gb18030"]);
  h.config.set("rules", [{ pattern: "legacy/**", encoding: "shiftjis" }]);

  // 1. Even with gb18030 enabled (causing SJIS_JA to round-trip in both shiftjis and gb18030), shiftjis wins CJK scoring and confirms the rule
  const ruledDoc = await h.openVisible(
    "legacy/ruled.txt",
    "utf8",
    (d) => d.encoding === "shiftjis" && h.status.text === "$(symbol-text) Shift JIS / CP932",
  );
  assert.equal(ruledDoc.encoding, "shiftjis");
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.diagnosticsFor("legacy/ruled.txt"), []);
  await h.closeDoc(ruledDoc);
  assert.equal(h.status.visible, false);
  assert.equal(h.currentInspection(ruledDoc), undefined);

  // 2. Identical-text 2-word Western file ("café naïve\n") auto-reopens cleanly as Windows-1252 and cleans up on close
  h.config.set("autoDetectEncodings", ["shiftjis", "eucjp"]);
  await h.fireConfigChange();
  const frenchDoc = await h.openVisible(
    "french.txt",
    "utf8",
    (d) => d.encoding === "windows1252" && h.status.visible,
  );
  assert.equal(frenchDoc.encoding, "windows1252");
  assert.equal(h.status.text, "$(symbol-text) Windows-1252");
  assert.deepEqual(h.diagnosticsFor("french.txt"), []);
  await h.editDoc(frenchDoc, "café naïve!\n");
  await h.saveDoc(frenchDoc);
  assert.deepEqual(h.errors, []);

  await h.closeDoc(frenchDoc);
  assert.equal(h.status.visible, false);
  assert.equal(h.currentInspection(frenchDoc), undefined);
});

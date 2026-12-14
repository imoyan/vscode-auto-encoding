import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  SJIS_JA,
  EUC_JA,
  AMBIGUOUS_KANA,
  TIED_KANJI,
  UNIDENTIFIABLE_LOSS,
  UTF8_CLEAN,
} from "./support/encodingSamples.js";
import { Uri } from "./support/editorDocuments.js";
import { harness } from "./support/editorHarness.js";

test("configured rule with mismatched disk bytes warns instead of green pass and never auto-reopens outside the rule", async (t) => {
  const h = await harness(t, { "ruled.txt": SJIS_JA });
  h.config.set("rules", [{ pattern: "**/*", encoding: "utf8" }]);
  h.config.set("autoReopen", true);
  h.warningResponses.push("Reopen as Shift JIS / CP932");

  const doc = await h.openVisible("ruled.txt", "utf8", (d) => d.encoding === "shiftjis" && h.status.text.includes("Open: Shift JIS / CP932"));
  // Did NOT auto-reopen to shiftjis even though autoReopen=true, because a rule exists; user clicked toast button
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Reopen as Shift JIS / CP932"]);
  assert.match(h.warnings[0]!.message, /configured encoding UTF-8.*Shift JIS \/ CP932/);
  assert.equal(doc.encoding, "shiftjis");
  assert.equal(h.status.text, "$(warning) Open: Shift JIS / CP932 / Rule: UTF-8");
  assert.equal(h.diagnosticsFor("ruled.txt").length, 1);

  // Manual override prevents subsequent autoReopen / duplicate warning spam when revisiting the editor
  h.warnings.length = 0;
  await h.showExistingInEditor(doc);
  assert.equal(h.warnings.length, 0);
  assert.equal(doc.encoding, "shiftjis");

  // Leaving the mismatch unresolved shows rule-body mismatch status instead of $(pass)
  const h2 = await harness(t, { "ruled2.txt": SJIS_JA });
  h2.config.set("rules", [{ pattern: "**/*", encoding: "utf8" }]);
  h2.warningResponses.push(undefined);
  await h2.openVisible("ruled2.txt", "utf8", () => h2.warnings.length === 1);
  assert.equal(h2.status.text, "$(warning) Rule: UTF-8 (Actual: Shift JIS / CP932)");
  assert.ok(h2.status.backgroundColor);
  assert.equal(h2.diagnosticsFor("ruled2.txt").length, 1);
});

test("warnOnOpen=false suppresses open toasts while keeping status/diagnostics, and non-file URIs are ignored", async (t) => {
  const h = await harness(t, { "quiet-sjis.txt": SJIS_JA, "quiet-ruled.txt": SJIS_JA });
  h.config.set("autoReopen", false);
  h.config.set("warnOnOpen", false);
  h.config.set("rules", [{ pattern: "quiet-ruled.txt", encoding: "utf8" }]);

  const unruled = await h.openVisible("quiet-sjis.txt", "utf8", (d) => h.currentInspection(d) !== undefined);
  assert.equal(h.warnings.length, 0);
  assert.equal(h.diagnosticsFor("quiet-sjis.txt").length, 1);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Detected: Shift JIS / CP932 (no rule)");
  assert.equal(unruled.encoding, "utf8");

  await h.openVisible("quiet-ruled.txt", "utf8", (d) => h.currentInspection(d) !== undefined);
  assert.equal(h.warnings.length, 0);
  assert.equal(h.diagnosticsFor("quiet-ruled.txt").length, 1);
  assert.equal(h.status.text, "$(warning) Rule: UTF-8 (Actual: Shift JIS / CP932)");

  const untitledUri = new Uri("Untitled-1", "untitled");
  const untitled = h.openVisibleWithoutWait("Untitled-1", "utf8", untitledUri, "plain");
  await h.settle();
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.diagnosticsForUri(untitledUri), []);
  assert.equal(h.currentInspection(untitled), undefined);
  assert.equal(h.status.visible, false);
});

test("unresolved candidateMismatch (unruled and ruled) stays quiet without toast while keeping status/diagnostics, and ruled decodeLoss keeps 1-button prompt", async (t) => {
  const h = await harness(t, {
    "unruled-ambig.txt": TIED_KANJI,
    "ruled-ambig.txt": AMBIGUOUS_KANA,
    "ruled-loss.txt": UNIDENTIFIABLE_LOSS,
  });

  await h.openVisible("unruled-ambig.txt", "utf8", () => h.status.text === "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.warnings.length, 0);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.diagnosticsFor("unruled-ambig.txt").length, 1);

  h.config.set("rules", [{ pattern: "ruled-*", encoding: "utf8" }]);
  await h.fireConfigChange();
  h.warnings.length = 0;
  await h.openVisible("ruled-ambig.txt", "utf8", () => h.status.text === "$(warning) Rule: UTF-8 (candidates)");
  assert.equal(h.warnings.length, 0);
  assert.equal(h.status.text, "$(warning) Rule: UTF-8 (candidates)");
  assert.equal(h.diagnosticsFor("ruled-ambig.txt").length, 1);

  h.warnings.length = 0;
  h.warningResponses.push(undefined);
  await h.openVisible("ruled-loss.txt", "utf8", () => h.warnings.length === 1 && h.status.text === "$(warning) Rule: UTF-8 (decode loss)");
  assert.deepEqual(h.warnings[0]!.buttons, ["Inspect and Reopen"]);
  assert.equal(h.status.text, "$(warning) Rule: UTF-8 (decode loss)");
  assert.equal(h.diagnosticsFor("ruled-loss.txt").length, 1);
});

test("ruled UTF-8 file opened as UTF-8 with autoReopen=false keeps current reading without broken reopen button", async (t) => {
  const h = await harness(t, { "exception.java": UTF8_CLEAN });
  h.config.set("rules", [{ pattern: "**/*.java", encoding: "shiftjis" }]);
  h.config.set("autoReopen", false);

  const doc = await h.openVisible("exception.java", "utf8", () => h.warnings.length === 1);
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Convert to Shift JIS / CP932 and Save"]);
  assert.match(h.warnings[0]!.message, /keeping the current encoding/);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932");
  assert.equal(h.diagnosticsFor("exception.java").length, 1);

  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "expected"), false);
    return undefined;
  });
  await h.command("inspectActiveFile");

  await h.editDoc(doc, "説明: edited\n");
  await h.saveDoc(doc);
  assert.deepEqual(h.errors, [
    "Save warning: exception.java is open as UTF-8, while the configured encoding rule is Shift JIS / CP932.",
  ]);
});

test("ruled ambiguous Shift JIS / EUC-JP file keeps candidates on UTF-8 open and accepts rule candidate via menu", async (t) => {
  const h = await harness(t, { "ambig.dat": AMBIGUOUS_KANA });
  h.config.set("rules", [{ pattern: "*.dat", encoding: "shiftjis" }]);
  h.config.set("autoReopen", true);
  h.warningResponses.push(undefined);

  const doc = await h.openVisible("ambig.dat", "utf8", () => h.status.text === "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932 (candidates)");
  assert.equal(doc.encoding, "utf8");
  assert.equal(h.reopenedCalls.length, 0);
  assert.equal(h.warnings.length, 0);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932 (candidates)");
  assert.match(h.diagnosticsFor("ambig.dat")[0]!.message, /Current encoding \(UTF-8\) and configured rule \(Shift JIS \/ CP932\)/);

  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "expected"), false);
    return items.find((item) => item.action === "candidate" && item.encoding === "shiftjis");
  });
  await h.command("inspectActiveFile");
  await h.waitFor(() => doc.encoding === "shiftjis" && h.status.text === "$(symbol-text) Shift JIS / CP932", "reopened as ruled shiftjis");
  assert.deepEqual(h.diagnosticsFor("ambig.dat"), []);
  assert.equal(h.runtime.isManualEncodingOverride(doc.uri as unknown as import("vscode").Uri), false);
});

test("three-way mismatch (rule, disk bytes, and current encoding all differ) guides to disk encoding without broken rule reopen", async (t) => {
  // 1. detectedMismatch: rule=shiftjis, disk=eucjp, doc=utf8
  const h1 = await harness(t, { "three-way.dat": EUC_JA });
  h1.config.set("rules", [{ pattern: "*.dat", encoding: "shiftjis" }]);
  h1.warningResponses.push(undefined);

  const doc1 = await h1.openVisible("three-way.dat", "utf8", () => h1.warnings.length === 1);
  assert.equal(h1.currentInspection(doc1)?.status, "detectedMismatch");
  assert.equal(h1.currentInspection(doc1)?.ruleConfirmed, false);
  assert.deepEqual(h1.warnings[0]!.buttons, ["Reopen as EUC-JP"]);
  assert.match(h1.warnings[0]!.message, /rule: Shift JIS \/ CP932.*EUC-JP/);
  assert.equal(h1.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932 (Actual: EUC-JP)");
  assert.match(h1.diagnosticsFor("three-way.dat")[0]!.message, /Detected: EUC-JP/);

  // Saving without fixing reports both rule mismatch and disk EUC-JP mismatch
  await h1.editDoc(doc1, "edited\n");
  await h1.saveDoc(doc1, EUC_JA);
  assert.equal(h1.errors.length, 1);
  assert.match(h1.errors[0]!, /configured encoding rule is Shift JIS \/ CP932\..*saved bytes \(EUC-JP\)/);

  // QuickPick offers detected EUC-JP reopen and switches cleanly
  h1.picks.push((items: Record<string, unknown>[]) => {
    const expected = items.find((item) => item.action === "expected");
    assert.ok(expected);
    assert.match(String(expected.label), /Reopen with auto-detected encoding \(EUC-JP\)/);
    return expected;
  });
  await h1.command("inspectActiveFile");
  await h1.waitFor(() => doc1.encoding === "eucjp" && h1.status.text === "$(warning) Open: EUC-JP / Rule: Shift JIS / CP932", "switched to EUC-JP");
  assert.equal(h1.currentInspection(doc1)?.status, "ok");

  // 2. decodeLoss: rule=shiftjis, disk=UNIDENTIFIABLE_LOSS, doc=utf8 (no expected action button in QuickPick)
  const h2 = await harness(t, { "loss-three-way.dat": UNIDENTIFIABLE_LOSS });
  h2.config.set("rules", [{ pattern: "*.dat", encoding: "shiftjis" }]);
  h2.warningResponses.push(undefined);

  const doc2 = await h2.openVisible("loss-three-way.dat", "utf8", () => h2.warnings.length === 1);
  assert.equal(h2.currentInspection(doc2)?.status, "decodeLoss");
  assert.equal(h2.currentInspection(doc2)?.ruleConfirmed, false);
  assert.deepEqual(h2.warnings[0]!.buttons, ["Inspect and Reopen"]);
  assert.equal(h2.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932 (decode loss)");

  h2.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "expected"), false);
    return undefined;
  });
  await h2.command("inspectActiveFile");
});

test("utf8bom rule keeps 0-byte files compatible while surfacing missing BOM on non-empty ASCII with 1-click toast conversion", async (t) => {
  const h = await harness(t, {
    "empty.txt": new Uint8Array(),
    "ascii-no-bom.txt": new TextEncoder().encode("hello\n"),
  });
  h.config.set("rules", [{ pattern: "**/*", encoding: "utf8bom" }]);

  // 1. 0-byte empty file auto-reopens as UTF-8 with BOM so first save writes EF BB BF.
  const emptyDoc = await h.openVisible(
    "empty.txt",
    "utf8",
    (d) => d.encoding === "utf8bom" && h.status.text === "$(symbol-text) UTF-8 with BOM",
  );
  assert.equal(emptyDoc.encoding, "utf8bom");
  assert.deepEqual(h.diagnosticsFor("empty.txt"), []);

  // 2. Non-empty BOM-less ASCII file surfaces Actual: UTF-8, Diagnostic, and 1-click toast conversion + Undo.
  h.warnings.length = 0;
  h.warningResponses.push(undefined);
  const asciiDoc = await h.openVisible(
    "ascii-no-bom.txt",
    "utf8",
    () => h.warnings.length === 1,
  );
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Rule: UTF-8 with BOM (Actual: UTF-8)");
  assert.equal(
    h.diagnosticsFor("ascii-no-bom.txt")[0]?.message,
    "Saved bytes differ from configured rule (UTF-8 with BOM). Detected: UTF-8",
  );
  assert.deepEqual(h.warnings[0]?.buttons, ["Convert to UTF-8 with BOM and Save"]);

  // Close and reopen, clicking the 1-click toast action to convert to UTF-8 with BOM
  h.events.get("close")!.fire(asciiDoc);
  h.warnings.length = 0;
  h.warningResponses.push("Convert to UTF-8 with BOM and Save");
  const reopenedAscii = await h.openVisible(
    "ascii-no-bom.txt",
    "utf8",
    (d) => d.encoding === "utf8bom" && h.status.text === "$(symbol-text) UTF-8 with BOM",
  );
  assert.deepEqual(
    new Uint8Array(await readFile(reopenedAscii.uri.fsPath)),
    Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("hello\n")]),
  );
  assert.deepEqual(h.diagnosticsFor("ascii-no-bom.txt"), []);

  h.warningResponses.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.deepEqual(
    new Uint8Array(await readFile(reopenedAscii.uri.fsPath)),
    new TextEncoder().encode("hello\n"),
  );
});

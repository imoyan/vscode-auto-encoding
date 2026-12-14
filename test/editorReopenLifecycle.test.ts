import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { SJIS_JA, UTF8_CLEAN } from "./support/encodingSamples.js";
import { harness } from "./support/editorHarness.js";

test("autoReopen falls back to warnOnOpen without looping when openTextDocument returns the original encoding, and resets failure state on save/fileChange/close/config", async (t) => {
  // 1. Unruled detectedMismatch with failing openTextDocument
  const h1 = await harness(t, { "loop.txt": SJIS_JA });
  h1.config.set("autoReopen", true);
  h1.warningResponses.push(undefined);
  let openAttempts = 0;
  h1.setOpenDocumentOverride(async (uri, opts, fallback) => {
    openAttempts += 1;
    const existing = h1.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (existing && opts?.encoding === "shiftjis") {
      // Simulate VS Code ignoring encoding option and returning original encoding
      return existing;
    }
    return fallback(uri, opts);
  });

  const doc = await h1.openVisible("loop.txt", "utf8", () => h1.warnings.length === 1);
  assert.equal(doc.encoding, "utf8");
  assert.equal(openAttempts, 1);
  assert.equal(h1.warnings.length, 1);
  assert.deepEqual(h1.warnings[0]!.buttons, ["Reopen as Shift JIS / CP932"]);
  assert.equal(h1.diagnosticsFor("loop.txt").length, 1);
  const ops = h1.state.get("encodingOperations.v1") as Array<{ kind: string }> | undefined;
  assert.ok(!ops?.some((entry) => entry.kind === "reopen"));

  // Revisiting editor does not retry failed autoReopen or spam duplicate warnings
  await h1.showExistingInEditor(doc);
  assert.equal(openAttempts, 1);
  assert.equal(h1.warnings.length, 1);

  // fileChange clears failure record so autoReopen can succeed once openTextDocument works
  h1.setOpenDocumentOverride(undefined);
  await h1.fireFileChange("loop.txt");
  await h1.waitFor(() => doc.encoding === "shiftjis", "autoReopen recovers after fileChange");

  // 2. Ruled autoReopen with failing openTextDocument falls back to warnOnOpen and clears failure on save/config/close
  const h2 = await harness(t, { "ruled-loop.txt": SJIS_JA });
  h2.config.set("rules", [{ pattern: "**/*", encoding: "shiftjis" }]);
  h2.config.set("autoReopen", true);
  h2.warningResponses.push(undefined);
  let ruledAttempts = 0;
  h2.setOpenDocumentOverride(async (uri, opts, fallback) => {
    ruledAttempts += 1;
    const existing = h2.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (existing && opts?.encoding === "shiftjis") return existing;
    return fallback(uri, opts);
  });

  const ruledDoc = await h2.openVisible("ruled-loop.txt", "utf8", () => h2.warnings.length === 1);
  assert.equal(ruledDoc.encoding, "utf8");
  assert.equal(ruledAttempts, 1);
  assert.deepEqual(h2.warnings[0]!.buttons, ["Reopen with Expected Encoding"]);

  await h2.showExistingInEditor(ruledDoc);
  assert.equal(ruledAttempts, 1);

  // Config change clears failure record
  h2.setOpenDocumentOverride(undefined);
  await h2.fireConfigChange();
  await h2.waitFor(() => ruledDoc.encoding === "shiftjis", "ruled autoReopen recovers after configChange");

  // Save and close also clear failure records
  const h3 = await harness(t, { "save-close-loop.txt": SJIS_JA });
  h3.config.set("autoReopen", true);
  h3.warningResponses.push(undefined);
  h3.setOpenDocumentOverride(async (uri, opts, fallback) => {
    const existing = h3.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (existing && opts?.encoding === "shiftjis") return existing;
    return fallback(uri, opts);
  });
  const doc3 = await h3.openVisible("save-close-loop.txt", "utf8", () => h3.warnings.length === 1);
  h3.setOpenDocumentOverride(undefined);
  await h3.editDoc(doc3, "dirty");
  await h3.saveDoc(doc3, SJIS_JA, { fireFileChange: false });
  await h3.waitFor(() => doc3.encoding === "shiftjis", "autoReopen recovers after save");

  const h4 = await harness(t, { "close-loop.txt": SJIS_JA });
  h4.config.set("autoReopen", true);
  h4.warningResponses.push(undefined);
  h4.setOpenDocumentOverride(async (uri, opts, fallback) => {
    const existing = h4.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());
    if (existing && opts?.encoding === "shiftjis") return existing;
    return fallback(uri, opts);
  });
  const doc4 = await h4.openVisible("close-loop.txt", "utf8", () => h4.warnings.length === 1);
  await h4.closeDoc(doc4);
  h4.setOpenDocumentOverride(undefined);
  const reopened4 = await h4.openVisible("close-loop.txt", "utf8", (d) => d.encoding === "shiftjis");
  assert.equal(reopened4.encoding, "shiftjis");
});

test("editing after ruleUnconfirmed or during reopening never interrupts with dirty reopen toasts and preserves queued config updates", async (t) => {
  const h = await harness(t, { "unconfirmed.java": UTF8_CLEAN, "queued.txt": SJIS_JA });
  h.config.set("rules", [{ pattern: "**/*.java", encoding: "shiftjis" }]);
  h.config.set("autoReopen", true);

  const doc = await h.openVisible("unconfirmed.java", "utf8", () => h.warnings.length === 1);
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(h.warnings[0]!.buttons, ["Convert to Shift JIS / CP932 and Save"]);
  assert.match(h.warnings[0]!.message, /keeping the current encoding/);

  // Typing 1 character must NOT trigger a new "Reopen with Expected Encoding" toast
  await h.editDoc(doc, "edited\n");
  assert.equal(h.warnings.length, 1);

  // Queued configuration change during reopening is not dropped
  let releaseOpen!: () => void;
  let enteredOpen = false;
  const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
  h.setOpenDocumentOverride(async (uri, opts, fallback) => {
    if (uri.fsPath.endsWith("queued.txt") && opts?.encoding === "shiftjis") {
      enteredOpen = true;
      await openGate;
    }
    return fallback(uri, opts);
  });
  h.config.set("rules", [{ pattern: "queued.txt", encoding: "shiftjis" }]);
  const queuedDoc = h.openVisibleWithoutWait("queued.txt", "utf8");
  await h.waitFor(() => enteredOpen && h.diagnosticsFor("queued.txt").length === 1, "initial rule check started");
  // Remove rule while reopening is awaiting openTextDocument -> queued config change re-evaluates to clean Shift JIS
  h.config.set("rules", []);
  const configPromise = h.fireConfigChange();
  releaseOpen();
  await configPromise;
  await h.waitFor(() => queuedDoc.encoding === "shiftjis" && h.diagnosticsFor("queued.txt").length === 0, "queued configuration change evaluated after reopen");
  assert.equal(queuedDoc.encoding, "shiftjis");
});

test("conversion or restore operation clears manual override and stale warnings", async (t) => {
  const h = await harness(t, { "manual.txt": SJIS_JA });
  h.config.set("autoReopen", true);
  const doc = await h.openVisible("manual.txt", "utf8", (d) => d.encoding === "shiftjis");
  assert.equal(doc.encoding, "shiftjis");

  // User manually overrides back to UTF-8
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.runtime.inspectActiveFile();
  await h.waitFor(() => doc.encoding === "utf8", "manual override to utf8");
  assert.equal(h.runtime.isManualEncodingOverride(doc.uri as unknown as import("vscode").Uri), true);

  // Real conversion + undo operation clears manual override and refreshes open document state
  h.warningResponses.push("Undo");
  assert.equal(await h.command("convertFile", doc.uri, "utf8"), true);
  assert.equal(h.runtime.isManualEncodingOverride(doc.uri as unknown as import("vscode").Uri), false);
  assert.equal(await h.command("undoLastConversion"), true);

  await h.showExistingInEditor(doc, () => doc.encoding === "shiftjis" && h.status.text.includes("Shift JIS / CP932"));
  assert.equal(doc.encoding, "shiftjis");

  // Failed manual reopen rolls back manualSides override so autoReopen/detection is not stuck disabled
  const hFail = await harness(t, { "rollback.txt": SJIS_JA });
  hFail.config.set("autoReopen", false);
  hFail.warningResponses.push(undefined);
  const rollbackDoc = await hFail.openVisible("rollback.txt", "utf8", () => hFail.warnings.length === 1);
  hFail.setOpenDocumentOverride(async () => { throw new Error("reopen failed"); });
  hFail.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "shiftjis"),
  );
  await hFail.runtime.inspectActiveFile();
  assert.equal(hFail.errors.length, 1);
  assert.equal(hFail.runtime.isManualEncodingOverride(rollbackDoc.uri as unknown as import("vscode").Uri), false);
});

test("toast reopen button checks closed tabs and latest disk state before reopening", async (t) => {
  // 1. Tab closed before user clicks toast button
  const h1 = await harness(t, { "closed-before-click.txt": SJIS_JA });
  h1.config.set("autoReopen", false);
  let resolveToast1!: (value: string | undefined) => void;
  h1.window.showWarningMessage = (_msg: string, ...buttons: string[]) => {
    h1.warnings.push({ message: _msg, buttons });
    return new Promise<string | undefined>((resolve) => { resolveToast1 = resolve; });
  };
  const doc1 = await h1.openVisible("closed-before-click.txt", "utf8", () => h1.warnings.length === 1);
  await h1.closeDoc(doc1);
  resolveToast1("Reopen as Shift JIS / CP932");
  await h1.settle();
  assert.equal(h1.reopenedCalls.length, 0);
  assert.deepEqual(h1.diagnosticsFor("closed-before-click.txt"), []);

  // 2. Disk changed to valid UTF-8 before user clicks toast button
  const h2 = await harness(t, { "fixed-before-click.txt": SJIS_JA });
  h2.config.set("autoReopen", false);
  let resolveToast2!: (value: string | undefined) => void;
  h2.window.showWarningMessage = (_msg: string, ...buttons: string[]) => {
    h2.warnings.push({ message: _msg, buttons });
    return new Promise<string | undefined>((resolve) => { resolveToast2 = resolve; });
  };
  const doc2 = await h2.openVisible("fixed-before-click.txt", "utf8", () => h2.warnings.length === 1);
  h2.files["fixed-before-click.txt"] = UTF8_CLEAN;
  await writeFile(doc2.uri.fsPath, UTF8_CLEAN);
  resolveToast2("Reopen as Shift JIS / CP932");
  await h2.waitFor(
    () => h2.diagnosticsFor("fixed-before-click.txt").length === 0,
    "diagnostics cleared after stale toast check",
  );
  assert.equal(h2.reopenedCalls.length, 0);
  assert.deepEqual(h2.diagnosticsFor("fixed-before-click.txt"), []);
});

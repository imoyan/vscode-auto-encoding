import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  SJIS_JA,
  AMBIGUOUS_KANA,
  EUC_JA,
  TIED_KANJI,
  ISO2022JP_JA,
  UTF8_CLEAN,
  SJIS_JA_ASCII_OK,
} from "./support/encodingSamples.js";
import { Uri, TabInputTextDiff } from "./support/editorDocuments.js";
import { harness } from "./support/editorHarness.js";

test("status bar inspectActiveFile exposes rule shortcut and file conversion only on eligible file editors", async (t) => {
  const h = await harness(t, {
    "mismatch-rule.txt": UTF8_CLEAN,
    "matched-bytes.txt": SJIS_JA,
  });
  h.config.set("autoReopen", false);
  h.config.set("warnOnOpen", false);
  h.config.set("rules", [{ pattern: "**/*", encoding: "shiftjis" }]);

  // 1. Disk bytes (UTF-8) disagree with shiftjis rule -> convertRule shortcut converts and refreshes state.
  const mismatchDoc = await h.openVisible("mismatch-rule.txt", "utf8");
  await h.waitFor(() => h.currentInspection(mismatchDoc)?.ruleConfirmed === false, "rule mismatch inspected");
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.ok(items.some((item) => item.action === "convertRule" && item.encoding === "shiftjis"));
    assert.ok(items.some((item) => item.action === "convertFile"));
    return items.find((item) => item.action === "convertRule");
  });
  h.warningResponses.push("Convert");
  await h.command("inspectActiveFile");
  await h.waitFor(
    () => mismatchDoc.encoding === "shiftjis" && h.status.text === "$(symbol-text) Shift JIS / CP932",
    "converted via inspectActiveFile convertRule shortcut",
  );
  assert.deepEqual(new Uint8Array(await readFile(mismatchDoc.uri.fsPath)), SJIS_JA_ASCII_OK);
  assert.deepEqual(h.diagnosticsFor("mismatch-rule.txt"), []);
  assert.equal(h.shownPicks.length, 1);

  // 2. Once converted and aligned with rule, convertRule is absent while convertFile remains available.
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule"), false);
    assert.ok(items.some((item) => item.action === "convertFile"));
    return undefined;
  });
  await h.command("inspectActiveFile");

  // 3. When disk bytes already match rule (autoReopen=false, still opened in utf8), convertRule is NOT shown (reopen is right action).
  const matchedDoc = await h.openVisible("matched-bytes.txt", "utf8");
  await h.waitFor(() => h.currentInspection(matchedDoc)?.ruleConfirmed === true, "rule confirmed even while opened as utf8");
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule"), false);
    assert.ok(items.some((item) => item.action === "expected"));
    assert.ok(items.some((item) => item.action === "convertFile"));
    return undefined;
  });
  await h.command("inspectActiveFile");
});

test("inspectActiveFile ranks ambiguous candidates with non-ASCII line previews in normal editors", async (t) => {
  const withHeader = new Uint8Array([
    ...new TextEncoder().encode("// ASCII header line 1\n// ASCII header line 2\n"),
    ...AMBIGUOUS_KANA,
  ]);
  const h = await harness(t, { "header-ambig.txt": withHeader });
  h.config.set("autoReopen", false);
  await h.openVisible("header-ambig.txt", "utf8", () => h.status.text === "$(warning) Open: UTF-8 (candidates · no rule)");
  assert.equal(h.warnings.length, 0);

  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items[0]?.action, "candidate");
    assert.equal(items[0]?.encoding, "eucjp");
    assert.equal(items[0]?.description, "Likely · Display only (no save)");
    assert.match(String(items[0]?.detail), /^L3: /);
    assert.equal(items[1]?.action, "candidate");
    assert.equal(items[1]?.encoding, "shiftjis");
    assert.equal(items[1]?.description, "Display only (no save)");
    assert.match(String(items[1]?.detail), /^L3: /);
    return undefined;
  });
  await h.command("inspectActiveFile");

  // With autoReopen=true, QuickPick still shows all ranked candidates with Current encoding marked
  h.config.set("autoReopen", true);
  await h.fireConfigChange();
  await h.waitFor(() => h.status.text === "$(symbol-text) EUC-JP", "auto-reopened as eucjp");
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items[0]?.encoding, "eucjp");
    assert.equal(items[0]?.description, "Likely · Current encoding · Display only (no save)");
    assert.equal(items[1]?.encoding, "shiftjis");
    assert.equal(items[1]?.description, "Display only (no save)");
    return undefined;
  });
  await h.command("inspectActiveFile");
});

test("outside-workspace local files auto-reopen and show status without emitting workspace diagnostics", async (t) => {
  const h = await harness(t, {
    "external-sjis.txt": SJIS_JA_ASCII_OK,
    "external-jis.txt": ISO2022JP_JA,
  });
  await h.fireWorkspaceFoldersChange([]);

  const doc = await h.openVisible(
    "external-sjis.txt",
    "utf8",
    () => h.status.text === "$(symbol-text) Shift JIS / CP932",
  );
  assert.equal(doc.encoding, "shiftjis");
  assert.deepEqual(h.diagnosticsFor("external-sjis.txt"), []);

  // QuickPick on outside-workspace file offers convertFile with backup+Undo description, omitting rule registration
  h.picks.push((items: Record<string, unknown>[]) => {
    const convert = items.find((item) => item.action === "convertFile");
    assert.ok(convert);
    assert.equal(convert.description, "Rewrites the file with local backup and Undo");
    assert.equal(items.some((item) => item.action === "registerFile" || item.action === "registerFolder"), false);
    return undefined;
  });
  await h.command("inspectActiveFile");

  // ISO-2022-JP outside-workspace file offers 1-click conversion from both open toast and QuickPick
  h.warnings.length = 0;
  h.warningResponses.push(undefined);
  const jisDoc = await h.openVisible(
    "external-jis.txt",
    "utf8",
    () => h.status.text === "$(warning) Open: UTF-8 / Detected: ISO-2022-JP (JIS) (convertible)",
  );
  h.picks.push(
    (items: Record<string, unknown>[]) => {
      const jisConvert = items.find((item) => item.action === "convertFile");
      assert.ok(jisConvert);
      assert.match(String(jisConvert.description), /with local backup and Undo/);
      return jisConvert;
    },
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(
    () => jisDoc.getText() === "日本語\n",
    "converted outside-workspace ISO-2022-JP file via QuickPick",
  );
  h.warningResponses.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.deepEqual(new Uint8Array(await readFile(jisDoc.uri.fsPath)), ISO2022JP_JA);
});

test("statusBarVisibility respects relevant/compact/always, language-scoped files.encoding, manual overrides, and live config updates", async (t) => {
  const h = await harness(t, {
    "clean.md": UTF8_CLEAN,
    "build.bat": SJIS_JA,
    "utf8-script.bat": UTF8_CLEAN,
  });
  h.filesLanguageConfig.set("bat", { encoding: "shiftjis" });

  // 1. Default "relevant" hides clean default UTF-8 files
  const cleanDoc = await h.openVisible("clean.md", "utf8");
  assert.equal(h.status.visible, false);

  // 2. Language-scoped [bat] files.encoding="shiftjis" hides clean Shift JIS .bat opened in its language default
  const batDoc = await h.openVisible("build.bat", "shiftjis");
  assert.equal(batDoc.encoding, "shiftjis");
  assert.equal(h.status.visible, false);

  // 3. UTF-8 .bat opened under [bat] files.encoding="shiftjis" auto-reopens as UTF-8 and IS shown in "relevant"
  const utf8Bat = await h.openVisible(
    "utf8-script.bat",
    "shiftjis",
    (d) => d.encoding === "utf8" && h.status.visible,
  );
  assert.equal(utf8Bat.encoding, "utf8");
  assert.equal(h.status.visible, true);
  assert.equal(h.status.text, "$(symbol-text) UTF-8");

  // 4. Switching back to clean.md hides status in "relevant", expands to icon in "compact", and shows full label in "always"
  await h.showExistingInEditor(cleanDoc);
  assert.equal(h.status.visible, false);

  h.config.set("statusBarVisibility", "compact");
  await h.fireConfigChange();
  assert.equal(h.status.visible, true);
  assert.equal(h.status.text, "$(symbol-text)");
  assert.match(String(h.status.tooltip), /Current: UTF-8/);
  assert.equal(h.status.command, "autoEncoding.inspectActiveFile");

  h.config.set("statusBarVisibility", "always");
  await h.fireConfigChange();
  assert.equal(h.status.visible, true);
  assert.equal(h.status.text, "$(symbol-text) UTF-8");

  h.config.set("statusBarVisibility", "relevant");
  await h.fireConfigChange();
  assert.equal(h.status.visible, false);

  // 5. Live files.encoding change immediately updates status bar visibility without reopening
  h.filesConfig.set("encoding", "shiftjis");
  await h.fireConfigChange("files.encoding");
  assert.equal(h.status.visible, true);
  assert.equal(h.status.text, "$(symbol-text) UTF-8");

  h.filesConfig.delete("encoding");
  await h.fireConfigChange("files.encoding");
  assert.equal(h.status.visible, false);

  // 6. Manual reopen override on clean.md makes status bar visible even in "relevant"
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.command("inspectActiveFile");
  await h.waitFor(() => h.status.visible, "manual override surfaces status bar");
  assert.equal(h.status.visible, true);
  assert.equal(h.status.text, "$(symbol-text) UTF-8");
});

test("in-place Git side alignment refreshes the comparison status bar when the working editor holds active focus", async (t) => {
  const h = await harness(t, { "sjis-open.dat": SJIS_JA });
  const fileDoc = h.makeDoc("sjis-open.dat", "shiftjis");
  const gitUri = new Uri(fileDoc.uri.fsPath, "git", "ref=HEAD");
  const gitDoc = h.makeDoc("sjis-open.dat", "utf8", "broken", gitUri);

  h.setActiveTab({
    input: new TabInputTextDiff(gitUri, fileDoc.uri),
    label: "sjis-open.dat (Working Tree)",
    isPreview: false,
  });
  h.window.activeTextEditor = { document: fileDoc };
  h.window.visibleTextEditors = [{ document: gitDoc }, { document: fileDoc }];

  let releaseOpen: (() => void) | undefined;
  const openStarted = new Promise<void>((resolve) => {
    h.setOpenDocumentOverride(async (uri, opts, fallback) => {
      if (uri.scheme === "git") {
        resolve();
        await new Promise<void>((done) => {
          releaseOpen = done;
        });
      }
      return fallback(uri, opts);
    });
  });

  h.events.get("open")?.fire(gitDoc);
  await openStarted;
  h.events.get("tabs")?.fire({});
  h.events.get("active")?.fire({ document: fileDoc });
  await h.waitFor(
    () => h.status.text.startsWith("$(warning) Left (Git): UTF-8"),
    "comparison status before releasing the pending Git reopen",
  );
  assert.equal(
    h.status.text,
    "$(warning) Left (Git): UTF-8 / Right (Working): Shift JIS / CP932",
  );

  releaseOpen?.();
  await h.waitFor(() => gitDoc.encoding === "shiftjis", "git side reopened as shiftjis");
  await h.waitFor(
    () => h.status.text.startsWith("$(symbol-text) Left (Git): Shift JIS"),
    "comparison status after Git alignment",
  );
  assert.equal(
    h.status.text,
    "$(symbol-text) Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932",
  );
  assert.equal(h.status.backgroundColor, undefined);
});

test("Agents Window Changes view with mixed encodings aligns without warning toasts and surfaces diagnostics on tied files", async (t) => {
  const h = await harness(t, {
    "sjis.dat": SJIS_JA,
    "eucjp.dat": EUC_JA,
    "tied.dat": TIED_KANJI,
  });
  h.config.set("autoReopen", false);

  const sjisFile = h.makeDoc("sjis.dat", "utf8");
  const sjisGit = h.makeDoc(
    "sjis.dat",
    "utf8",
    "broken",
    new Uri(sjisFile.uri.fsPath, "git", JSON.stringify({ path: sjisFile.uri.fsPath, ref: "HEAD" })),
  );
  const eucFile = h.makeDoc("eucjp.dat", "utf8");
  const eucGit = h.makeDoc(
    "eucjp.dat",
    "utf8",
    "broken",
    new Uri(eucFile.uri.fsPath, "git", JSON.stringify({ path: eucFile.uri.fsPath, ref: "HEAD" })),
  );
  const tiedFile = h.makeDoc("tied.dat", "utf8");
  const tiedGit = h.makeDoc(
    "tied.dat",
    "utf8",
    "broken",
    new Uri(tiedFile.uri.fsPath, "git", JSON.stringify({ path: tiedFile.uri.fsPath, ref: "HEAD" })),
  );

  h.setActiveTab({ input: undefined, label: "Changes", isPreview: false });
  h.window.activeTextEditor = { document: sjisFile };
  h.window.visibleTextEditors = [
    { document: sjisGit },
    { document: sjisFile },
    { document: eucGit },
    { document: eucFile },
    { document: tiedGit },
    { document: tiedFile },
  ];

  h.events.get("visible")?.fire(h.window.visibleTextEditors);
  await h.waitFor(
    () =>
      sjisGit.encoding === "shiftjis" &&
      sjisFile.encoding === "shiftjis" &&
      eucGit.encoding === "eucjp" &&
      eucFile.encoding === "eucjp",
    "mixed-encoding Agents Window Changes pairs aligned despite autoReopen=false",
  );
  await h.waitFor(
    () => h.diagnosticsFor("tied.dat").length > 0 && h.status.text.includes("+1 warning"),
    "tied.dat diagnostic and multi-diff warning summary",
  );

  assert.equal(tiedGit.encoding, "utf8");
  assert.equal(tiedFile.encoding, "utf8");
  assert.deepEqual(h.warnings, []);
  assert.deepEqual(h.diagnosticsFor("sjis.dat"), []);
  assert.deepEqual(h.diagnosticsFor("eucjp.dat"), []);
  const tiedDiags = h.diagnosticsFor("tied.dat");
  assert.equal(tiedDiags.length, 1);
  assert.match(tiedDiags[0]?.message ?? "", /Candidates: Shift JIS \/ CP932 \/ EUC-JP/);
  assert.match(h.status.text, /^\$\(warning\) sjis\.dat · Left \(Git\): Shift JIS \/ CP932 \/ Right \(Working\): Shift JIS \/ CP932 \(\+1 warning · 3 encodings\)$/);
  assert.ok(h.status.backgroundColor);
});

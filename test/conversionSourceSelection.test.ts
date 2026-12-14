import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { harness } from "./support/usabilityHarness.js";
import { installMultiEncodingCodec } from "./support/multiEncodingCodec.js";

test("single file conversion supports 1-screen presets, EOL-only CP932 alias preservation, rule ordering, shortcuts and Explorer Uri[] safety", async (t) => {
  const aliasCrlf = Uint8Array.from([0xfa, 0x4a, 0x0d, 0x0a, 0x41, 0x0d, 0x0a]);
  const sjisLf = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]);
  const h = await harness(t, {
    "alias.txt": aliasCrlf,
    "ja.txt": sjisLf,
    "ascii.txt": "plain\r\n",
  });
  installMultiEncodingCodec(h);
  h.config.set("rules", [
    { pattern: "ja.txt", encoding: "utf8" },
    { pattern: "ascii.txt", encoding: "shiftjis" },
  ]);

  // 1. EOL-only on CP932 alias file keeps 0xfa 0x4a untouched and undoes cleanly.
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => !item.targetEncoding && item.targetLineEnding === "lf"),
  );
  assert.equal(await h.command("convertFile", h.uri("alias.txt")), true);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("alias.txt").fsPath)),
    Uint8Array.from([0xfa, 0x4a, 0x0a, 0x41, 0x0a]),
  );
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.deepEqual(new Uint8Array(await readFile(h.uri("alias.txt").fsPath)), aliasCrlf);

  // 2. Combined encoding + EOL conversion in 1 screen shows current EOL and places rule encoding first.
  h.shownPicks.length = 0;
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8" && item.targetLineEnding === "crlf"),
  );
  assert.equal(await h.command("convertFile", h.uri("ja.txt")), true);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("ja.txt").fsPath)),
    new TextEncoder().encode("日本語\r\n"),
  );
  assert.equal(h.shownPicks[0]?.items[0]?.targetEncoding, "utf8");
  assert.match(String(h.shownPicks[0]?.items[0]?.description), /current: LF/);
  assert.match(String(h.shownPicks[0]?.items[0]?.description), /Rule target/);
  assert.equal(
    h.shownPicks[0]?.items.some((item) => item.targetEncoding === "shiftjis" && !item.targetLineEnding),
    false,
  );

  // 3. Pure ASCII + shiftjis rule for EOL-only does not emit a false rule-mismatch confirmation warning.
  h.messages.length = 0;
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => !item.targetEncoding && item.targetLineEnding === "lf"),
  );
  assert.equal(await h.command("convertFile", h.uri("ascii.txt")), true);
  assert.equal(await readFile(h.uri("ascii.txt").fsPath, "utf8"), "plain\n");
  assert.equal(
    h.messages.some((message) => message.includes("configured encoding rule")),
    false,
  );

  // 4. Explorer Uri[] passed as second argument does NOT trigger shortcut bypass; string target DOES bypass preset picker.
  h.shownPicks.length = 0;
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("ja.txt"), [h.uri("ja.txt")]), true);
  assert.equal(h.shownPicks.length, 1);

  h.shownPicks.length = 0;
  assert.equal(await h.command("convertFile", h.uri("ascii.txt"), "utf8bom"), true);
  assert.equal(h.shownPicks.length, 0);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("ascii.txt").fsPath)),
    Uint8Array.from([0xef, 0xbb, 0xbf, ...Buffer.from("plain\n")]),
  );
});

test("single file conversion prompts source with previews when bytes are ambiguous or conflict with a Western rule", async (t) => {
  const ambiguousEuc = Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0a]);
  const sjisOrWin1252 = Uint8Array.from([0x83, 0x41, 0x0a]);
  const h = await harness(t, {
    "ambig.txt": ambiguousEuc,
    "conflict.txt": sjisOrWin1252,
  });
  installMultiEncodingCodec(h);
  h.config.set("rules", [{ pattern: "conflict.txt", encoding: "windows1252" }]);

  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    { encoding: "eucjp" },
  );
  h.confirmations.push("Convert");
  assert.equal(await h.command("convertFile", h.uri("ambig.txt")), true);
  const ambigSourcePick = h.shownPicks.at(-1)!;
  assert.equal(ambigSourcePick.title, "Select Current Encoding");
  assert.equal(ambigSourcePick.items[0]?.encoding, "eucjp");
  assert.match(String(ambigSourcePick.items[0]?.description), /Likely/);
  assert.equal(ambigSourcePick.items[0]?.detail, "L1: あい");
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("ambig.txt").fsPath)),
    new TextEncoder().encode("あい\n"),
  );

  h.shownPicks.length = 0;
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    { encoding: "windows1252" },
  );
  h.confirmations.push("Convert");
  assert.equal(await h.command("convertFile", h.uri("conflict.txt")), true);
  const conflictPick = h.shownPicks.at(-1)!;
  assert.equal(conflictPick.title, "Select Current Encoding");
  assert.equal(conflictPick.items[0]?.encoding, "windows1252");
  assert.match(String(conflictPick.items[0]?.description), /Rule target/);
  assert.equal(conflictPick.items[0]?.detail, "L1: ƒA");
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("conflict.txt").fsPath)),
    new TextEncoder().encode("ƒA\n"),
  );
});

test("folder auto source conversion handles mixed encodings, preserves ambiguous rules only on EOL-only, and trusts clear CP932 in manual shiftjis mode", async (t) => {
  const bomCrlf = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("本文\r\n")]);
  const cp932Crlf = Uint8Array.from([0xfa, 0x4a, 0x0d, 0x0a, 0x93, 0xfa, 0x0d, 0x0a]);
  const eucAmbigCrlf = Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0d, 0x0a]);
  const westernCrlf = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);
  const h = await harness(t, {
    "batch/bom.txt": bomCrlf,
    "batch/cp932.txt": cp932Crlf,
    "batch/utf8.txt": "既にUTF8\n",
    "batch/ambig.txt": eucAmbigCrlf,
    "batch/ruled-ambig.txt": eucAmbigCrlf,
    "batch/western.txt": westernCrlf,
  });
  installMultiEncodingCodec(h);
  h.config.set("rules", [{ pattern: "batch/ruled-ambig.txt", encoding: "eucjp" }]);

  // 1. Auto-detect folder encoding conversion to UTF-8 (without extra source picker prompt!).
  h.information.push("View Excluded Reasons");
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    undefined,
    (items: Record<string, unknown>[]) => {
      assert.deepEqual([...items.map((item) => item.label)].sort(), ["bom.txt", "cp932.txt"]);
      assert.ok(items.every((item) => item.picked === true && item.needsConfirmation === false));
      return items;
    },
  );
  h.confirmations.push("Convert");
  assert.equal(await h.command("convertFolder", h.uri("batch")), true);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("batch/bom.txt").fsPath)),
    new TextEncoder().encode("本文\r\n"),
  );
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("batch/cp932.txt").fsPath)),
    new TextEncoder().encode("Ⅰ\r\n日\r\n"),
  );
  const excludedPick = h.shownPicks.find((pick) => pick.title?.includes("Excluded Files"))!;
  assert.equal(
    excludedPick.items.find((item) => item.label === "ambig.txt")?.description,
    "Encoding could not be uniquely identified",
  );
  assert.equal(
    excludedPick.items.find((item) => item.label === "western.txt")?.description,
    "Encoding could not be uniquely identified",
  );
  assert.equal(
    excludedPick.items.find((item) => item.label === "ruled-ambig.txt")?.description,
    "A different encoding rule applies",
  );
  assert.ok(h.messages.some((message) => message.includes("Converted 2 file(s) to UTF-8.")));
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);
  assert.deepEqual(new Uint8Array(await readFile(h.uri("batch/bom.txt").fsPath)), bomCrlf);
  assert.deepEqual(new Uint8Array(await readFile(h.uri("batch/cp932.txt").fsPath)), cp932Crlf);

  // 2. Auto-detect EOL-only conversion preserves each file encoding, CP932 alias bytes, and disambiguates ruled-ambig.txt.
  h.messages.length = 0;
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => !item.targetEncoding && item.targetLineEnding === "lf"),
    (items: Record<string, unknown>[]) => {
      assert.deepEqual(
        [...items.map((item) => item.label)].sort(),
        ["bom.txt", "cp932.txt", "ruled-ambig.txt"],
      );
      assert.ok(items.every((item) => item.picked === true && item.needsConfirmation === false));
      return items;
    },
  );
  h.confirmations.push("Convert");
  assert.equal(await h.command("convertFolder", h.uri("batch")), true);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("batch/bom.txt").fsPath)),
    Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("本文\n")]),
  );
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("batch/cp932.txt").fsPath)),
    Uint8Array.from([0xfa, 0x4a, 0x0a, 0x93, 0xfa, 0x0a]),
  );
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("batch/ruled-ambig.txt").fsPath)),
    Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0a]),
  );
  assert.ok(
    h.messages.some((message) => message.includes("Converted line endings to LF in 3 file(s).")),
  );
  h.confirmations.push("Undo");
  assert.equal(await h.command("undoLastConversion"), true);

  // 3. Manual shiftjis re-extraction via "Specify Source Encoding & Rescan" selects clear CP932 alias file without false ISO-8859-1 confirmation warning.
  h.config.set("rules", []);
  h.information.push("Specify Source Encoding & Rescan");
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    { encoding: "shiftjis" },
    (items: Record<string, unknown>[]) => {
      const cp932 = items.find((item) => item.label === "cp932.txt");
      const ambig = items.find((item) => item.label === "ambig.txt");
      assert.equal(cp932?.picked, true);
      assert.equal(cp932?.needsConfirmation, false);
      assert.equal(ambig?.picked, false);
      assert.equal(ambig?.needsConfirmation, true);
      return undefined;
    },
  );
  assert.equal(await h.command("convertFolder", h.uri("batch")), false);
});

test("single file conversion previews non-ASCII lines across encodings, skips false BOM preview on ASCII, and enforces modal confirmation on ambiguous sources", async (t) => {
  const sjisLf = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]);
  const asciiBom = Uint8Array.from([0xef, 0xbb, 0xbf, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x0a]);
  const ambiguousEuc = Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0a]);
  const h = await harness(t, {
    "ja.txt": sjisLf,
    "ascii-bom.txt": asciiBom,
    "ambig.txt": ambiguousEuc,
  });
  installMultiEncodingCodec(h);

  // 1. Shift JIS single-file preset shows decoded non-ASCII preview and converts without modal confirmation.
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
  );
  assert.equal(await h.command("convertFile", h.uri("ja.txt")), true);
  assert.match(String(h.shownPicks[0]?.placeHolder), /Preview: L1: 日本語/);
  assert.deepEqual(
    new Uint8Array(await readFile(h.uri("ja.txt").fsPath)),
    new TextEncoder().encode("日本語\n"),
  );

  // 2. Pure ASCII with UTF-8 BOM strips U+FEFF so no false Preview is shown.
  h.shownPicks.length = 0;
  h.picks.push(() => undefined);
  assert.equal(await h.command("convertFile", h.uri("ascii-bom.txt")), false);
  assert.doesNotMatch(String(h.shownPicks[0]?.placeHolder), /Preview:/);

  // 3. Ambiguous single file requires modal confirmation; cancelling aborts without modifying disk.
  h.shownPicks.length = 0;
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    { encoding: "eucjp" },
  );
  // No "Convert" pushed into confirmations -> user cancels modal
  assert.equal(await h.command("convertFile", h.uri("ambig.txt")), false);
  assert.deepEqual(new Uint8Array(await readFile(h.uri("ambig.txt").fsPath)), ambiguousEuc);
});

test("source rescan reports the file limit if the folder grows during selection", async (t) => {
  const original = Uint8Array.from([0xa4, 0xa2, 0xa4, 0xa4, 0x0a]);
  const h = await harness(t, { "batch/ambiguous.txt": original });
  installMultiEncodingCodec(h);
  h.config.set("maxScanFiles", 1);
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    async () => {
      await writeFile(h.uri("batch/added.txt").fsPath, "added");
      return { encoding: "shiftjis" };
    },
  );

  assert.equal(await h.command("convertFolder", h.uri("batch")), false);
  assert.ok(h.messages.some((message) => message.includes("more than 1 files")));
  assert.deepEqual(new Uint8Array(await readFile(h.uri("batch/ambiguous.txt").fsPath)), original);
  assert.equal(await readFile(h.uri("batch/added.txt").fsPath, "utf8"), "added");
});

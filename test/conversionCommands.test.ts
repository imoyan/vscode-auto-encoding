import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { harness } from "./support/usabilityHarness.js";

test("conversion reports skipped paths and warns before replacing a normal backup", async (t) => {
  const h = await harness(t, {
    "ready.txt": "abc",
    "same.txt": new Uint8Array([0xef, 0xbb, 0xbf, 0x61]),
    "binary.txt": "a\0b",
    "large.txt": "x".repeat(2048),
  });
  h.config.set("maxFileSizeKB", 1);
  h.state.set("autoEncoding.lastConversionBackup", h.uri("backup").toString());
  h.information.push("View Excluded Reasons");
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
    undefined,
    (items: Record<string, unknown>[]) => items,
  );
  h.confirmations.push("Convert");
  const selection = await h.selection();
  assert.equal(selection?.selected.length, 1);
  assert.equal(selection?.selected[0]?.relativePath, "ready.txt");
  const report = h.shownPicks.find((pick) => pick.title?.includes("Excluded Files"))!;
  assert.ok(
    report.items.some(
      (item) => item.label === "binary.txt" && item.description === "Excluded as binary",
    ),
  );
  assert.ok(
    report.items.some(
      (item) => item.label === "large.txt" && item.description === "Exceeds file size limit",
    ),
  );
  assert.ok(h.messages.some((message) => message.includes("previous backup will be deleted")));
});

test("cancelling backup replacement yields no conversion; protected backups retain their notice", async (t) => {
  const h = await harness(t, { "ready.txt": "abc" });
  const backup = h.uri("backup").toString();
  h.state.set("autoEncoding.lastConversionBackup", backup);
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
    (items: unknown[]) => items,
  );
  assert.equal(await h.selection(), undefined);
  assert.equal(h.state.get("autoEncoding.lastConversionBackup"), backup);
  h.state.set("autoEncoding.protectedConversionBackup", backup);
  h.confirmations.push("Keep Backup and Continue", "Convert");
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
    (items: unknown[]) => items,
  );
  const before = h.messages.length;
  assert.ok(await h.selection());
  assert.ok(h.messages.slice(before).some((message) => message.includes("previous restore is incomplete")));
  assert.ok(
    !h.messages.slice(before).some((message) => message.includes("previous backup will be deleted")),
  );
});

test("Western single-byte ambiguity prompts source encoding and is never preselected for conversion", async (t) => {
  const h = await harness(t, { "western.txt": new Uint8Array([0xe9]) });
  const decode = h.workspace.decode;
  const encode = h.workspace.encode;
  h.workspace.decode = async (bytes, options) => {
    if (options.encoding === "iso88591" || options.encoding === "windows1252") {
      return String.fromCharCode(...bytes);
    }
    return decode(bytes, options);
  };
  h.workspace.encode = async (text, options) => {
    if (options.encoding === "iso88591" || options.encoding === "windows1252") {
      return Uint8Array.from(text, (char) => char.charCodeAt(0));
    }
    return encode(text, options);
  };
  h.picks.push(
    (items: Record<string, unknown>[]) =>
      items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    { encoding: "iso88591" },
    (items: Record<string, unknown>[]) => {
      assert.equal(items.length, 1);
      assert.equal(items[0]?.picked, false);
      assert.equal(items[0]?.needsConfirmation, true);
      return undefined;
    },
  );
  await h.selection();
  assert.ok(h.shownPicks.some((pick) => pick.items.some((item) => item.label === "western.txt")));
});

test("single file conversion previews decoded ISO-2022-JP text, hides EOL-only presets, and converts to UTF-8", async (t) => {
  const jisBytes = Uint8Array.from([
    0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x38, 0x6c, 0x1b, 0x28, 0x42, 0x0a,
  ]);
  const h = await harness(t, { "jis.txt": jisBytes });
  let hasEolOnlyPreset = true;
  h.picks.push((items: Record<string, unknown>[]) => {
    hasEolOnlyPreset = items.some((item) => !item.targetEncoding && Boolean(item.targetLineEnding));
    return items.find((item) => item.targetEncoding === "utf8" && !item.targetLineEnding);
  });
  const selected = await h.fileSelection("jis.txt");
  assert.ok(selected);
  const placeHolder = h.shownPicks[0]?.placeHolder ?? "";
  assert.match(placeHolder, /ISO-2022-JP \(JIS\)/);
  assert.match(placeHolder, /Preview: L1: 日本語/);
  assert.equal(hasEolOnlyPreset, false);
  assert.equal(selected.sourceEncoding, "iso2022jp");
  assert.equal(selected.targetEncoding, "utf8");
});

test("single file conversion skips folder enumeration and preserves EOL immediately after preset selection", async (t) => {
  const h = await harness(t, { "a.txt": "日本語\r\n内部\n", "b.txt": "other" });
  h.config.set("conversionExclude", "**/*");
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  const selection = await h.fileSelection("a.txt", "utf8bom");
  assert.equal(selection?.selected.length, 1);
  assert.equal(selection?.selected[0]?.uri.toString(), h.uri("a.txt").toString());
  assert.equal(selection?.targetEncoding, "utf8bom");
  assert.equal(selection?.targetLineEnding, undefined);
  assert.deepEqual(h.searchPatterns, []);
  assert.equal(h.shownPicks.length, 1);
  assert.equal(h.shownPicks[0]?.items[0]?.targetEncoding, "utf8bom");
  assert.match(String(h.shownPicks[0]?.items[0]?.description), /Rule target/);
  assert.equal(
    h.shownPicks[0]?.items.some((item) => item.targetEncoding === "utf8" && !item.targetLineEnding),
    false,
  );
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "日本語\r\n内部\n");
});

test("single file conversion refuses dirty documents and supports cancelling preset picker", async (t) => {
  const h = await harness(t, { "a.txt": "日本語\n" });
  h.workspace.textDocuments.push({ uri: h.uri("a.txt"), isDirty: true });
  assert.equal(await h.fileSelection("a.txt"), undefined);
  assert.equal(h.shownPicks.length, 0);
  assert.ok(h.messages.some((message) => message.includes("save the file before converting")));
  h.workspace.textDocuments.length = 0;
  h.picks.push(() => undefined);
  assert.equal(await h.fileSelection("a.txt"), undefined);
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "日本語\n");
});

test("single file conversion explains unrepresentable content without saving", async (t) => {
  const h = await harness(t, { "a.txt": "日本語\n" });
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "windows1252" && !item.targetLineEnding),
  );
  assert.equal(await h.fileSelection("a.txt"), undefined);
  assert.ok(h.messages.some((message) => message.includes("Characters unrepresentable in target encoding")));
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "日本語\n");
});

test("single file conversion reports no change when source and target match", async (t) => {
  const h = await harness(t, { "a.txt": "日本語\n" });
  assert.equal(await h.command("convertFile", h.uri("a.txt"), "utf8"), false);
  assert.ok(h.messages.some((message) => message.includes("No conversion needed")));
});

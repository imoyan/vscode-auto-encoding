import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { classifyLineEndings, classifyTextLineEndings } from "../src/scanCore.js";
import { Uri, harness } from "./support/usabilityHarness.js";

test("setting budgets stop invalid operations and cache repeated editor lookups until invalidation", async (t) => {
  const h = await harness(t, { "a.txt": "hello\n" });
  h.config.set("rules", [{ pattern: "*.txt", encoding: "utf8" }]);
  for (let index = 0; index < 500; index++) assert.equal(h.badge("a.txt")?.badge, "U8");
  assert.equal(h.configReads.get("rules"), 1);
  h.config.set("rules", [{ pattern: "*.txt", encoding: "shiftjis" }]);
  h.configurationChanged();
  assert.equal(h.badge("a.txt")?.badge, "SJ");
  assert.equal(h.configReads.get("rules"), 2);
  h.foldersChanged();
  assert.equal(h.badge("a.txt")?.badge, "SJ");
  assert.equal(h.configReads.get("rules"), 3);
  h.config.set("rules", Array(257).fill({ pattern: "**", encoding: "utf8" }));
  h.configurationChanged();
  for (let index = 0; index < 500; index++) assert.equal(h.badge("a.txt"), undefined);
  assert.equal(h.configReads.get("rules"), 4);
  assert.equal(h.messages.filter((message) => message.includes("evaluation limit")).length, 1);
});

test("setting budgets reject exclusion expansion before conversion enumeration", async (t) => {
  const h = await harness(t, { "a.txt": "hello\n" });
  h.config.set("conversionExclude", "{1..1000000000}");
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.targetEncoding === "utf8bom" && !item.targetLineEnding),
  );
  await assert.rejects(h.selection(), /evaluation limit/);
  assert.equal(h.searchPatterns.length, 0);
});

test("current file inspection reports mixed endings from unsaved text and physical saved bytes", async (t) => {
  const h = await harness(t, { "a.txt": "a\r\nb\n", "large.txt": "x".repeat(2048) });
  h.config.set("maxFileSizeKB", 1);

  h.edit("a.txt", "line1\r\nline2\n");
  h.picks.push(() => undefined);
  await h.runtime.inspectActiveFile();
  assert.match(String(h.shownPicks.at(-1)?.title), /Mixed EOL.*unsaved buffer/);

  const cleanDoc = {
    uri: h.uri("a.txt"),
    fileName: h.uri("a.txt").fsPath,
    encoding: "utf8",
    isDirty: false,
    getText: () => "line1\nline2\n",
  };
  h.workspace.textDocuments = [cleanDoc];
  h.window.activeTextEditor = { document: cleanDoc };
  h.picks.push(() => undefined);
  await h.runtime.inspectActiveFile();
  assert.match(String(h.shownPicks.at(-1)?.title), /Mixed EOL/);

  const largeDoc = {
    uri: h.uri("large.txt"),
    fileName: h.uri("large.txt").fsPath,
    encoding: "utf8",
    isDirty: false,
    getText: () => "x".repeat(2048),
  };
  h.workspace.textDocuments = [largeDoc];
  h.window.activeTextEditor = { document: largeDoc };
  h.picks.push(() => undefined);
  await h.runtime.inspectActiveFile();
  assert.match(String(h.shownPicks.at(-1)?.title), /Unchecked/);
});

test("document and byte inspection agree on CR, CRLF, LF, empty and non-ASCII text", () => {
  for (const text of ["", "plain", "日本語\n", "日本語\r\n", "日本語\r", "a\nb\r\nc\rd"]) {
    assert.deepEqual(
      classifyTextLineEndings(text),
      classifyLineEndings(new TextEncoder().encode(text), "utf8"),
    );
  }
});

test("warnOnSave warns without rewriting successive saves and ignores removed enforceOnSave", async (t) => {
  const h = await harness(t, { "a.txt": "initial" });
  h.config.set("rules", [{ pattern: "**/*", encoding: "utf8bom" }]);
  await h.save("a.txt", "first");
  await h.save("a.txt", "newest");
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "newest");
  assert.equal(h.messages.filter((message) => message.startsWith("Save warning:")).length, 2);

  h.messages.length = 0;
  h.config.set("enforceOnSave", true);
  h.config.set("warnOnSave", false);
  await h.save("a.txt", "quiet");
  assert.equal(await readFile(h.uri("a.txt").fsPath, "utf8"), "quiet");
  assert.equal(h.messages.filter((message) => message.startsWith("Save warning:")).length, 0);
});

test("save warns when a configured file contains a replacement character even if the encoding matches", async (t) => {
  const h = await harness(t, { "sample.java": "// 元のコメント" });
  h.config.set("rules", [{ pattern: "**/*.java", encoding: "utf8" }]);
  await h.save("sample.java", "// コメント\uFFFD");
  assert.ok(
    h.messages.some(
      (message) => message.startsWith("Save warning: sample.java") && message.includes("replacement characters"),
    ),
  );
  assert.equal(await readFile(h.uri("sample.java").fsPath, "utf8"), "// コメント\uFFFD");

  h.messages.length = 0;
  h.config.set("warnOnSave", false);
  await h.save("sample.java", "// コメント\uFFFD");
  assert.equal(h.messages.filter((message) => message.startsWith("Save warning:")).length, 0);

  h.config.set("warnOnSave", true);
  h.config.set("maxFileSizeKB", 1);
  await h.save("sample.java", "a".repeat(1024) + "\uFFFD");
  assert.equal(h.messages.filter((message) => message.startsWith("Save warning:")).length, 0);
});

test("shows the registered folder encoding badge and supports removing folder/file rules directly", async (t) => {
  const h = await harness(t, {
    "legacy/[source]/Main.java": "class Main {}",
    "legacy/[source]/Inherited.java": "class Inherited {}",
    "handwritten/Sub.java": "class Sub {}",
    "other.java": "",
    "not-a-folder": "",
  });
  h.config.set("rules", [
    { pattern: "legacy/\\[source\\]/Main.java", encoding: "utf8" },
    { pattern: "legacy/\\[source\\]/**", encoding: "shiftjis" },
    { pattern: "handwritten/**/*", encoding: "eucjp" },
    { pattern: "not-a-folder/**", encoding: "shiftjis" },
  ]);
  const folder = await h.folderBadge("legacy/[source]");
  assert.equal(folder?.badge, "SJ");
  assert.equal(folder?.color, undefined);
  assert.match(String(folder?.tooltip), /Folder rule: Shift JIS \/ CP932/);
  const handwrittenFolder = await h.folderBadge("handwritten");
  assert.equal(handwrittenFolder?.badge, "EJ");
  assert.equal(handwrittenFolder?.color, undefined);
  assert.equal(h.badge("legacy/[source]/Main.java")?.badge, "U8");
  assert.equal(h.badge("legacy/[source]/Main.java")?.color, undefined);
  assert.equal(h.badge("legacy/[source]/Inherited.java"), undefined);
  assert.equal(h.badge("handwritten/Sub.java"), undefined);
  assert.equal(await h.folderBadge("not-a-folder"), undefined);
  assert.equal(h.badge("other.java"), undefined);

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.action === "remove"),
  );
  assert.equal(await h.command("configureFolder", h.uri("legacy/[source]")), true);
  assert.match(h.shownPicks.at(-1)!.title!, /Rule: Shift JIS \/ CP932/);
  assert.match(String(h.shownPicks.at(-1)!.items[0]?.description), /Current rule/);
  assert.equal(await h.folderBadge("legacy/[source]"), undefined);
});

test("file settings override a folder setting without changing sibling files and can be removed", async (t) => {
  const h = await harness(t, { "one.txt": "a", "two.txt": "b" });
  h.config.set("rules", [{ pattern: "**/*", encoding: "utf8" }]);
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.encoding === "utf8bom"),
  );
  await h.command("configureFile", h.uri("one.txt"));
  assert.equal(h.badge("one.txt")?.badge, "UB");
  assert.equal(h.badge("one.txt")?.color, undefined);
  assert.equal(h.badge("two.txt"), undefined);

  h.config.set("explorerBadges", "all");
  assert.equal(h.badge("two.txt")?.badge, "U8");
  assert.equal(h.badge("two.txt")?.color, undefined);
  h.config.delete("explorerBadges");

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.action === "remove"),
  );
  await h.command("configureFile", h.uri("one.txt"));
  assert.equal(h.badge("one.txt"), undefined);
  h.config.set("explorerBadges", "all");
  assert.equal(h.badge("one.txt")?.badge, "U8");
});

test("removing the last rule persists an empty array so inherited rules do not reappear", async (t) => {
  const h = await harness(t, { "inherited/a.txt": "a" });
  h.inheritedConfig.set("rules", [{ pattern: "inherited/**", encoding: "shiftjis" }]);
  assert.equal((await h.folderBadge("inherited"))?.badge, "SJ");

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.action === "remove"),
  );
  assert.equal(await h.command("configureFolder", h.uri("inherited")), true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.config.get("rules"))), []);
  assert.equal(await h.folderBadge("inherited"), undefined);
});

test("rule registration places the active encoding first and accepts deleted Git resources", async (t) => {
  const h = await harness(t, { "legacy/open.dat": "abc\n" });
  const deletedTarget = h.uri("legacy/deleted.dat");
  const deletedGit = Object.assign(new Uri(deletedTarget.fsPath), {
    scheme: "git",
    with: () => deletedTarget,
    toString: () => `git://${deletedTarget.fsPath}?ref=HEAD`,
  });
  const gitDoc = {
    uri: deletedGit,
    fileName: deletedTarget.fsPath,
    encoding: "shiftjis",
    isDirty: false,
    version: 1,
    getText: () => "日本語\n",
  };
  h.workspace.textDocuments.push(gitDoc);
  h.window.activeTextEditor = { document: gitDoc };

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.encoding === "shiftjis"),
  );
  await h.command("configureFile", deletedGit);
  assert.equal(h.shownPicks.at(-1)!.items[0]?.encoding, "shiftjis");
  assert.match(String(h.shownPicks.at(-1)!.items[0]?.description), /Current encoding/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.config.get("rules"))), [
    { pattern: "legacy/deleted.dat", encoding: "shiftjis" },
  ]);

  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.encoding === "shiftjis"),
  );
  await h.command("configureFolder", h.uri("legacy"));
  assert.equal(h.shownPicks.at(-1)!.items[0]?.encoding, "shiftjis");
  assert.match(String(h.shownPicks.at(-1)!.items[0]?.description), /Current encoding/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.config.get("rules"))), [
    { pattern: "legacy/**", encoding: "shiftjis" },
    { pattern: "legacy/deleted.dat", encoding: "shiftjis" },
  ]);
});

test("rule changes preserve sibling rules added while the picker is open", async (t) => {
  const h = await harness(t, { "one.txt": "one", "two.txt": "two" });
  const sibling = { pattern: "two.txt", encoding: "shiftjis" };
  h.picks.push((items: Record<string, unknown>[]) => {
    h.config.set("rules", [sibling]);
    return items.find((item) => item.encoding === "utf8bom");
  });
  assert.equal(await h.command("configureFile", h.uri("one.txt")), true);
  assert.equal(h.badge("one.txt")?.badge, "UB");
  assert.equal(h.badge("two.txt")?.badge, "SJ");

  h.picks.push((items: Record<string, unknown>[]) => {
    h.config.set("rules", [
      { ...sibling, encoding: "eucjp" },
      { pattern: "one.txt", encoding: "utf8bom" },
    ]);
    return items.find((item) => item.action === "remove");
  });
  assert.equal(await h.command("configureFile", h.uri("one.txt")), true);
  assert.equal(h.badge("one.txt"), undefined);
  assert.equal(h.badge("two.txt")?.badge, "EJ");
});

test("updating a shadowed file rule reports the effective rule without reordering it", async (t) => {
  const h = await harness(t, { "one.txt": "abc" });
  h.config.set("explorerBadges", "all");
  h.config.set("rules", [
    { pattern: "**/*", encoding: "shiftjis" },
    { pattern: "one.txt", encoding: "utf8" },
  ]);
  h.picks.push((items: Record<string, unknown>[]) =>
    items.find((item) => item.encoding === "utf8bom"),
  );
  assert.equal(await h.command("configureFile", h.uri("one.txt")), true);
  assert.equal(h.badge("one.txt")?.badge, "SJ");
  assert.deepEqual(JSON.parse(JSON.stringify(h.config.get("rules"))), [
    { pattern: "**/*", encoding: "shiftjis" },
    { pattern: "one.txt", encoding: "utf8bom" },
  ]);
  assert.match(h.messages.at(-1) ?? "", /one\.txt.*UTF-8 with BOM.*\*\*\/\*.*Shift JIS/);
});

test("updating a folder lifts it above a parent default without changing other folders", async (t) => {
  const h = await harness(t, { "legacy/a.dat": "a", "other/b.dat": "b" });
  h.config.set("rules", [
    { pattern: "**/*", encoding: "utf8" },
    { pattern: "legacy/**", encoding: "eucjp" },
  ]);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.encoding === "shiftjis"));
  await h.command("configureFolder", h.uri("legacy"));
  h.config.set("explorerBadges", "all");
  assert.equal(h.badge("legacy/a.dat")?.badge, "SJ");
  assert.equal(h.badge("other/b.dat")?.badge, "U8");
});

test("registering a parent folder keeps an existing child folder exception", async (t) => {
  const h = await harness(t, { "src/legacy/a.dat": "a", "src/b.dat": "b" });
  h.config.set("rules", [{ pattern: "src/legacy/**", encoding: "shiftjis" }]);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"));
  await h.command("configureFolder", h.uri("src"));
  h.config.set("explorerBadges", "all");
  assert.equal(h.badge("src/legacy/a.dat")?.badge, "SJ");
  assert.equal(h.badge("src/b.dat")?.badge, "U8");
});

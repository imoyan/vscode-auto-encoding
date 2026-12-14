import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Uri, harness } from "./support/gitComparisonHarness.js";

test("a configured rule reopens both Git comparison sides in place without re-invoking vscode.diff", async (t) => {
  const h = await harness(t, { rule: "shiftjis", preview: true });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.shownDocs, []);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.commands, []);
});

test("an unsaved working file is never reopened while its Git side still follows the rule", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri); const working = h.doc(h.fileUri); working.isDirty = true;
  h.show(h.headUri, h.fileUri);
  await h.align();
  assert.deepEqual(h.opened.map((entry) => entry.uri.scheme), ["git"]);
  assert.equal(working.encoding, "utf8");
});

test("without a rule the Git side follows a working file already opened in a non-default encoding", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), true);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "shiftjis" }]);
  const second = await harness(t);
  second.doc(second.headUri); second.doc(second.fileUri);
  second.show(second.headUri, second.fileUri);
  assert.equal(await second.align(), false);
  assert.deepEqual(second.opened, []);
});

test("staged and history comparisons (Git on both sides) use the open working file's encoding", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri); h.doc(h.indexUri); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.indexUri);
  await h.align();
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["shiftjis", "shiftjis"]);
  assert.deepEqual(h.opened.map((entry) => entry.uri.query), ["ref=HEAD", "ref=~"]);
});

test("autoReopenGitComparison=false leaves comparisons alone", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, []);
});

test("comparisons without a Git side are not touched automatically", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const other = h.doc(Uri.file(path.join(h.root, "b.dat"))); h.doc(h.fileUri);
  h.show(other.uri, h.fileUri);
  assert.equal(await h.align(), false);
});

test("the status bar explains matches, mismatches and unconfigured files", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const head = h.doc(h.headUri, "utf8"); const working = h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(warning\) Left \(Git\): UTF-8 \/ Right \(Working\): Shift JIS/);
  assert.ok(h.status.backgroundColor);
  assert.match(String(h.status.tooltip), /One side differs from the expected encoding/);
  assert.match(String(h.status.tooltip), /never modifies files/);
  head.encoding = "shiftjis";
  h.updateStatus(working);
  assert.match(h.status.text, /^\$\(symbol-text\) /);
  assert.equal(h.status.backgroundColor, undefined);

  const plain = await harness(t);
  const file = plain.doc(plain.fileUri, "shiftjis");
  plain.updateStatus(file);
  assert.equal(plain.status.text, "$(symbol-text) Shift JIS / CP932");
  assert.match(String(plain.status.tooltip), /preserved in VS Code Git comparisons/);
});

test("normal editor status distinguishes current decoding from the effective rule", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const doc = h.doc(h.fileUri, "utf8");
  h.updateStatus(doc);
  assert.equal(h.status.text, "$(warning) Open: UTF-8 / Rule: Shift JIS / CP932");
  assert.match(String(h.status.tooltip), /Source: workspace \/ \*\*\/\*\.dat/);
  doc.encoding = "shiftjis";
  h.updateStatus(doc);
  assert.equal(h.status.text, "$(symbol-text) Shift JIS / CP932");
  assert.match(String(h.status.tooltip), /Open: Shift JIS \/ CP932/);
});

test("the menu reopens both comparison sides at the expected encoding without saving", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "expected"));
  await h.inspect();
  assert.match(h.shown[0]!.title!, /Left \(Git\): UTF-8 \/ Right \(Working\): UTF-8/);
  assert.ok(h.shown[0]!.items.some((item) => item.action === "registerFolder"));
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["shiftjis", "shiftjis"]);
  assert.deepEqual(h.errors, []);
});

test("a single side can be reopened on purpose and stays that way", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri, "shiftjis"); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "original"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "utf8"),
  );
  await h.inspect();
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "utf8" }]);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, [{ uri: h.headUri, encoding: "utf8" }]);
});

test("the menu refuses to reopen an unsaved side but still reopens the other", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); const working = h.doc(h.fileUri); working.isDirty = true;
  h.show(h.headUri, h.fileUri);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "expected"));
  await h.inspect();
  assert.deepEqual(h.opened.map((entry) => entry.uri.scheme), ["git"]);
  assert.ok(h.errors.some((message) => message.includes("unsaved changes")));
});

test("a comparison the user has navigated away from is not restored after reopening", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.hooks.onOpen = () => h.switchTab();
  await h.align();
  assert.equal(h.opened.length, 2);
  assert.deepEqual(h.commands, []);
});

test("cancelling the registration picker never reopens the document", async (t) => {
  const h = await harness(t, { rule: "shiftjis", autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri, "utf16le");
  h.show(h.headUri, h.fileUri);
  h.hooks.command = () => false;
  h.picks.push((items: Record<string, unknown>[]) => {
    assert.equal(items.some((item) => item.action === "convertRule" || item.action === "convertFile"), false);
    return items.find((item) => item.action === "registerFile");
  });
  await h.inspect();
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.commands.map((call) => call[0]), ["autoEncoding.configureFile"]);
});

test("a saved registration reopens both comparison sides at the new rule", async (t) => {
  const h = await harness(t, { autoReopenGitComparison: false });
  h.doc(h.headUri); h.doc(h.fileUri);
  h.show(h.headUri, h.fileUri);
  h.hooks.command = () => { h.config.rules = [{ pattern: "**/*.dat", encoding: "eucjp" }]; return true; };
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "registerFolder"));
  await h.inspect();
  assert.deepEqual(h.opened.map((entry) => entry.encoding), ["eucjp", "eucjp"]);
});

test("reopening only the working side keeps the Git side as it is without a rule", async (t) => {
  const h = await harness(t);
  h.doc(h.headUri, "shiftjis"); h.doc(h.fileUri, "shiftjis");
  h.show(h.headUri, h.fileUri);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "modified"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "eucjp"),
  );
  await h.inspect();
  assert.deepEqual(h.opened, [{ uri: h.fileUri, encoding: "eucjp" }]);
  assert.equal(await h.align(), false);
  assert.deepEqual(h.opened, [{ uri: h.fileUri, encoding: "eucjp" }]);
});

for (const reason of ["dirty", "exception"]) {
  test(`a rejected manual comparison reopen leaves auto alignment enabled (${reason})`, async (t) => {
    const h = await harness(t, { rule: "shiftjis" });
    h.doc(h.headUri);
    const working = h.doc(h.fileUri);
    h.show(h.headUri, h.fileUri);
    if (reason === "dirty") working.isDirty = true;
    else h.hooks.onOpen = () => { throw new Error("unavailable"); };
    h.picks.push(
      (items: Record<string, unknown>[]) => items.find((item) => item.action === "modified"),
      (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "eucjp"),
    );
    await h.inspect();
    assert.equal(h.errors.length, 1);
    working.isDirty = false;
    h.hooks.onOpen = undefined;
    assert.equal(await h.align(), true);
    assert.deepEqual(h.encodings(), { "gitref=HEAD": "shiftjis", file: "shiftjis" });
  });
}

test("a partially blocked comparison keeps only the successful manual selection", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  h.doc(h.headUri);
  const working = h.doc(h.fileUri);
  working.isDirty = true;
  h.show(h.headUri, h.fileUri);
  h.picks.push(
    (items: Record<string, unknown>[]) => items.find((item) => item.action === "choose"),
    (items: Record<string, unknown>[]) => items.find((item) => item.encoding === "eucjp"),
  );
  await h.inspect();
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "eucjp", file: "utf8" });
  working.isDirty = false;
  assert.equal(await h.align(), true);
  assert.deepEqual(h.encodings(), { "gitref=HEAD": "eucjp", file: "shiftjis" });
});

import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { SJIS_JA } from "./support/encodingSamples.js";
import { Uri, harness } from "./support/gitComparisonHarness.js";

test("a focused snapshot registers the working folder and refreshes only its loaded comparisons", async (t) => {
  const h = await harness(t, { autoReopenGitComparison: false });
  const dir = path.join(h.root, "legacy");
  await mkdir(dir);
  const working = Uri.file(path.join(dir, "a.dat"));
  const snapshot = new Uri("chat-editing-snapshot-text-model", working.fsPath, "session=1");
  const sibling = Uri.file(path.join(dir, "b.dat"));
  const git = new Uri("git", sibling.fsPath, "ref=HEAD");
  const dirty = Uri.file(path.join(dir, "dirty.dat"));
  const outside = Uri.file(path.join(h.root, "legacy-other", "c.dat"));
  for (const uri of [working, sibling, dirty]) await writeFile(uri.fsPath, SJIS_JA);
  h.gitBlobs.set(git.toString(), SJIS_JA);
  h.doc(snapshot);
  h.doc(working);
  h.doc(git);
  h.doc(sibling);
  h.doc(dirty).isDirty = true;
  h.doc(outside);
  h.showMultiDiff([[snapshot, working], [git, sibling], [outside, dirty]], snapshot);
  h.hooks.command = (args) => {
    assert.equal(args[0], "autoEncoding.configureFolder");
    assert.equal(String(args[1]), Uri.file(dir).toString());
    h.config.rules = [{ pattern: "legacy/**", encoding: "shiftjis" }];
    return true;
  };
  h.picks.push((items: Record<string, unknown>[]) => {
    const option = items.find((item) => item.action === "registerFolder");
    assert.ok(option);
    assert.match(String(option.detail), /snapshot/i);
    return option;
  });
  await h.inspect(snapshot);
  assert.deepEqual(h.opened.map((entry) => entry.uri.toString()).sort(),
    [working, git, sibling].map((uri) => uri.toString()).sort());
  assert.ok(h.opened.every((entry) => entry.encoding === "shiftjis"));
  assert.deepEqual([...await readFile(working.fsPath)], [...SJIS_JA]);
});

test("a virtual-only comparison never derives a local folder from a snapshot path", async (t) => {
  const h = await harness(t);
  const before = new Uri("vscode-agent-host", h.filePath, "before");
  const after = new Uri("vscode-agent-host", h.filePath, "after");
  h.doc(before);
  h.doc(after);
  h.showMultiDiff([[before, after]]);
  let explained = false;
  h.vsc.window.showInformationMessage = async () => { explained = true; };
  await h.inspect(before);
  assert.equal(explained, true);
  assert.deepEqual(h.commands, []);
  assert.deepEqual(h.opened, []);
});

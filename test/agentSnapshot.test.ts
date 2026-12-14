import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { SJIS_JA, EUC_JA } from "./support/encodingSamples.js";
import { Uri, harness } from "./support/gitComparisonHarness.js";

const first = "a".repeat(40);
const second = "b".repeat(40);
const head = "c".repeat(40);

function fixture(h: Awaited<ReturnType<typeof harness>>) {
  const gitUri = (uri: Uri, ref: string) => new Uri("git", uri.path, JSON.stringify({ path: uri.path, ref }));
  const api = {
    getRepository: () => ({ rootUri: Uri.file(h.root), state: { HEAD: { commit: head } } }),
    toGitUri: gitUri,
  };
  h.hooks.gitApi = api;
  const snapshot = (sha: string, relative = path.basename(h.filePath)) => {
    const query = JSON.stringify({ sha, repoRelativePath: relative });
    const meta = { scheme: "git-blob", contentRef: true, fileUri: h.fileUri.toString(), query };
    const token = Buffer.from(JSON.stringify(meta)).toString("base64url");
    return Object.assign(new Uri("vscode-agent-host", h.fileUri.path, `_ah=${token}`), { authority: "local" });
  };
  return { snapshot, gitUri: (ref: string) => gitUri(h.fileUri, ref) };
}

test("agent diff uses the recorded commits on both sides even when HEAD differs", async (t) => {
  const h = await harness(t);
  const { snapshot, gitUri } = fixture(h);
  const before = snapshot(first);
  const after = snapshot(second);
  h.doc(before);
  h.doc(after);
  h.gitBlobs.set(gitUri(first).toString(), SJIS_JA);
  h.gitBlobs.set(gitUri(second).toString(), EUC_JA);
  h.showMultiDiff([[before, after]]);
  h.picks.push((items: unknown[]) => items[0]);
  await h.inspect(before);
  assert.deepEqual(h.opened, [
    { uri: gitUri(first), encoding: "shiftjis" },
    { uri: gitUri(second), encoding: "eucjp" },
  ]);
  assert.deepEqual(h.commands[0]?.slice(0, 3), ["vscode.diff", gitUri(first), gitUri(second)]);
});

test("missing, mismatched and non-immutable references cannot silently substitute HEAD", async (t) => {
  const h = await harness(t);
  const { snapshot, gitUri } = fixture(h);
  h.gitBlobs.set(gitUri(head).toString(), SJIS_JA);
  for (const uri of [snapshot(first), snapshot(first, "../a.dat"), snapshot("HEAD"), snapshot("abc")]) {
    h.doc(uri);
    h.picks.push((items: unknown[]) => items[0]);
    await h.inspect(uri);
  }
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.commands, []);
});

test("HEAD comparison is explicitly labeled and preserves a dirty working copy", async (t) => {
  const h = await harness(t);
  const { gitUri } = fixture(h);
  const before = new Uri("chat-editing-snapshot-text-model", h.filePath);
  h.doc(before);
  h.doc(h.fileUri).isDirty = true;
  h.gitBlobs.set(gitUri(head).toString(), SJIS_JA);
  h.showMultiDiff([[before, h.fileUri]]);
  h.picks.push((items: Record<string, unknown>[]) => {
    const choice = items.find((item) => item.action === "snapshot");
    assert.match(String(choice?.label), /Git HEAD/);
    assert.match(String(choice?.detail), /may differ/);
    return choice;
  });
  await h.inspect(before);
  assert.deepEqual(h.opened, [{ uri: gitUri(head), encoding: "shiftjis" }]);
  assert.deepEqual(h.commands[0]?.slice(0, 3), ["vscode.diff", gitUri(head), h.fileUri]);
});

test("a recorded version paired with a working file respects its folder rule and never uses HEAD", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const { snapshot, gitUri } = fixture(h);
  const before = snapshot(first);
  h.doc(before);
  h.doc(h.fileUri);
  h.gitBlobs.set(gitUri(first).toString(), SJIS_JA);
  h.showMultiDiff([[before, h.fileUri]]);
  h.picks.push((items: Record<string, unknown>[]) => items.find((item) => item.action === "snapshot"));
  await h.inspect(before);
  assert.deepEqual(h.commands[0]?.slice(0, 3), ["vscode.diff", gitUri(first), h.fileUri]);
  assert.equal(h.opened[0]?.encoding, "shiftjis");
  assert.ok(h.opened.every(({ uri }) => uri.scheme !== "vscode-agent-host"));
});

test("untrusted workspaces, remote snapshots and unavailable blobs do not open Git documents", async (t) => {
  const h = await harness(t, { rule: "shiftjis" });
  const { snapshot } = fixture(h);
  const uri = snapshot(first);
  h.doc(uri);
  h.vsc.workspace.isTrusted = false;
  await h.inspect(uri);
  h.vsc.workspace.isTrusted = true;
  const remote = Object.assign(snapshot(second), { authority: "remote" });
  h.doc(remote);
  await h.inspect(remote);
  assert.equal(h.shown.length, 0);
  h.picks.push((items: unknown[]) => items[0]);
  await h.inspect(uri);
  assert.equal(h.shown.length, 1);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.commands, []);
});

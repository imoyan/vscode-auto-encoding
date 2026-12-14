import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as vscode from "vscode";
import { openSnapshot, snapshotPlan } from "../../src/editorEncodingSnapshot.js";
import { previewLocalSnapshot } from "../../src/editorEncodingLocalSnapshot.js";
import { picks, vscodeProxy } from "./hostDriver.js";
import { waitFor, documentOf } from "./actions.js";

export async function verifyAgentSnapshot(tracked: vscode.WorkspaceFolder, git: string): Promise<void> {
  console.log("Host phase: agent-snapshot-encoding");
  const relative = "sjis-auto-commit.dat";
  const file = vscode.Uri.joinPath(tracked.uri, relative);
  const saved = await vscode.workspace.fs.readFile(file);
  const snapshot = (ref: string) => {
    const sha = execFileSync(git, ["rev-parse", ref], {
      cwd: tracked.uri.fsPath,
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    const metadata = JSON.stringify({
      scheme: "git-blob",
      fileUri: file.toString(),
      contentRef: true,
      query: JSON.stringify({ sha, repoRelativePath: relative }),
    });
    return vscode.Uri.from({
      scheme: "vscode-agent-host",
      authority: "local",
      path: file.path,
      query: `_ah=${Buffer.from(metadata).toString("base64url")}`,
    });
  };
  const original = snapshot("HEAD~1");
  const modified = snapshot("HEAD");
  const plan = snapshotPlan(original, { original, modified });
  assert.ok(plan && plan.kind === "exact");
  await openSnapshot(plan);
  await waitFor(() => {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!tab?.label.includes("Agent Snapshot from Git") || !(tab.input instanceof vscode.TabInputTextDiff)) return false;
    const left = documentOf(tab.input.original);
    const right = documentOf(tab.input.modified);
    return left?.encoding === "shiftjis" && right?.encoding === "shiftjis" &&
      left.getText().trim() === "日本語" && right.getText().trim() === "日本語テスト";
  }, () => "Expected a Git diff with the two original Japanese snapshot texts");
  assert.deepEqual(await vscode.workspace.fs.readFile(file), saved);
}

export async function verifyLocalSnapshot(plain: vscode.WorkspaceFolder): Promise<void> {
  console.log("Host phase: local-snapshot-no-git");
  const working = vscode.Uri.joinPath(plain.uri, "local-current.txt");
  const backup = vscode.Uri.joinPath(plain.uri, "local-before.dat");
  const before = await vscode.workspace.encode("変更前の日本語\n", { encoding: "shiftjis" });
  const current = Buffer.from("編集後の日本語\n");
  await vscode.workspace.fs.writeFile(backup, before);
  await vscode.workspace.fs.writeFile(working, current);
  const snapshot = await vscode.workspace.openTextDocument({ content: new TextDecoder().decode(before) });
  assert.ok(snapshot.getText().includes("\uFFFD"));
  picks.push(
    { title: "Select a candidate", label: "Select a local backup file…" },
    { title: "Confirm the candidate", label: "Shift JIS / CP932" },
  );
  await previewLocalSnapshot({ snapshot, working }, {
    showQuickPick: vscodeProxy.window.showQuickPick,
    showOpenDialog: async () => [backup],
  });
  assert.equal(picks.length, 0);
  await waitFor(() => {
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    if (!(tab?.input instanceof vscode.TabInputTextDiff)) return false;
    return tab.input.original.scheme === "auto-encoding-preview" &&
      documentOf(tab.input.original)?.getText().trim() === "変更前の日本語" &&
      documentOf(tab.input.modified)?.getText().trim() === "編集後の日本語";
  }, () => "Expected a read-only Japanese preview beside the non-Git working file");
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(backup)), Buffer.from(before));
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(working)), current);
}

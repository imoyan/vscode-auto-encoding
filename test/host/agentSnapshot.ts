import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as vscode from "vscode";
import { openSnapshot, snapshotPlan } from "../../src/editorEncodingSnapshot.js";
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

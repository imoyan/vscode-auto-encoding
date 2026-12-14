import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as vscode from "vscode";
import { release } from "node:os";
import { expectedErrors, decorationProviders } from "./hostDriver.js";
import { ConfigurationLimitError, MAX_SETTING_ENTRIES } from "../../src/boundedGlob.js";
import { verifyAgentSnapshot, verifyLocalSnapshot } from "./agentSnapshot.js";
import { verifyConversion } from "./conversion.js";
import { verifyEncodingRules } from "./encodingRules.js";
import { type GitExtension, verifyGitComparisons } from "./gitComparisons.js";

export async function run(): Promise<void> {
  console.log("Auto Encoding Extension Host suite started");
  const extension = vscode.extensions.getExtension("imoyan.auto-encoding");
  assert.ok(extension);
  console.log("Host phase: activate-extension");
  await extension.activate();
  console.log("Host phase: workspace-configuration");
  const folders = vscode.workspace.workspaceFolders;
  assert.ok(folders);
  const plain = folders.find((folder) => folder.name === "plain");
  assert.ok(plain);
  const tracked = folders.find((folder) => folder.name === "tracked");
  assert.ok(tracked);
  for (const folder of folders) {
    await vscode.workspace
      .getConfiguration("autoEncoding", folder.uri)
      .update("rules", [{ pattern: "**/*.txt", encoding: "utf8" }], vscode.ConfigurationTarget.WorkspaceFolder);
  }

  console.log("Host phase: activate-git");
  const git = vscode.extensions.getExtension<GitExtension>("vscode.git");
  assert.ok(git);
  await git.activate();
  const hostGit = git.exports.getAPI(1);
  const gitVersion = execFileSync(hostGit.git.path, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  console.log(
    `Host environment: ${process.platform}/${process.arch} ${release()}, ${gitVersion}, Node ${process.version}, VS Code ${vscode.version}`,
  );

  console.log("Host phase: configuration-limit-and-recovery");
  const plainConfig = vscode.workspace.getConfiguration("autoEncoding", plain.uri);
  const originalPlainRules = plainConfig.inspect("rules")?.workspaceFolderValue;
  const invalidRules = Array.from({ length: MAX_SETTING_ENTRIES + 1 }, () => ({
    pattern: "**/*.txt",
    encoding: "utf8",
  }));
  const limitMessage = new ConfigurationLimitError().message;
  try {
    expectedErrors.push(limitMessage);
    await plainConfig.update("rules", invalidRules, vscode.ConfigurationTarget.WorkspaceFolder);
    const cancellation = new vscode.CancellationTokenSource();
    const badDecoration = await decorationProviders[0]?.provideFileDecoration(
      vscode.Uri.joinPath(plain.uri, "check.txt"),
      cancellation.token,
    );
    cancellation.dispose();
    assert.equal(badDecoration, undefined);
    assert.ok(!expectedErrors.includes(limitMessage), "The extension must notify the user of the configuration limit");
  } finally {
    await plainConfig.update("rules", originalPlainRules, vscode.ConfigurationTarget.WorkspaceFolder);
  }

  await verifyConversion(plain);
  await verifyGitComparisons(tracked, hostGit);
  await verifyEncodingRules(plain, plainConfig);
  await verifyAgentSnapshot(tracked, hostGit.git.path);
  await verifyLocalSnapshot(plain);
  await fsWritePassed();
}

async function fsWritePassed(): Promise<void> {
  const { writeFile } = await import("node:fs/promises");
  const destination = process.env.FEG_HOST_RESULT;
  assert.ok(destination);
  await writeFile(destination, "passed", "utf8");
}

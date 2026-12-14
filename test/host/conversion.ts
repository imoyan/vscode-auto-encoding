import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile as writeNodeFile } from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { tmpdir } from "node:os";
import { picks, confirmations, errors, notices } from "./hostDriver.js";
import { readBackupResource } from "../../src/conversionBackup.js";
import { command, waitFor, writeObserved } from "./actions.js";

export async function verifyConversion(plain: vscode.WorkspaceFolder): Promise<void> {
  console.log("Host phase: conversion");
  const conversionFolder = vscode.Uri.joinPath(plain.uri, "convert");
  await vscode.workspace.fs.createDirectory(conversionFolder);
  const target = vscode.Uri.joinPath(conversionFolder, "sample.txt");
  const original = await vscode.workspace.encode("café\r\n", { encoding: "windows1252" });
  await writeObserved(target, original);
  picks.push(
    { title: "Select Target Format", label: "UTF-8 + LF" },
    { title: "Select Current Encoding", label: "Windows-1252" },
    { title: "Conversion candidates", all: true },
  );
  confirmations.push("Convert");
  const targetIsLoaded = () =>
    vscode.workspace.textDocuments.some((document) => document.uri.toString() === target.toString());
  assert.equal(targetIsLoaded(), false);
  await command("convertFolder", conversionFolder);
  assert.equal(targetIsLoaded(), false);
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(target)), Buffer.from("café\n"));
  confirmations.push("Undo");
  assert.equal(await command("undoLastConversion"), true, JSON.stringify({ errors, notices }));
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(target)), Buffer.from(original));

  const sibling = vscode.Uri.joinPath(conversionFolder, "sibling.txt");
  await writeObserved(sibling, original);
  picks.push(
    { title: "Select Target Format", label: "UTF-8" },
    { title: "Select Current Encoding", label: "Windows-1252" },
  );
  confirmations.push("Convert");
  assert.equal(await command("convertFile", target), true);
  assert.equal(targetIsLoaded(), false);
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(target)), Buffer.from("café\r\n"));
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(sibling)), Buffer.from(original));
  confirmations.push("Undo");
  assert.equal(await command("undoLastConversion"), true);
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(target)), Buffer.from(original));
  assert.equal(targetIsLoaded(), false);

  const externalDir = await mkdtemp(path.join(tmpdir(), "auto-encoding-host-external-"));
  try {
    const externalFile = vscode.Uri.file(path.join(externalDir, "external-sjis.txt"));
    const externalSjis = await vscode.workspace.encode("// 外部ファイル\r\n", {
      encoding: "shiftjis",
    });
    await writeNodeFile(externalFile.fsPath, externalSjis);
    assert.equal(vscode.workspace.getWorkspaceFolder(externalFile), undefined);
    picks.push({ title: "Select Target Format", label: "UTF-8" });
    assert.equal(await command("convertFile", externalFile), true);
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(externalFile)),
      Buffer.from("// 外部ファイル\r\n", "utf8"),
    );
    confirmations.push("Undo");
    assert.equal(await command("undoLastConversion"), true);
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(externalFile)),
      Buffer.from(externalSjis),
    );
  } finally {
    await rm(externalDir, { recursive: true, force: true });
  }

  const cp932AliasHost = vscode.Uri.joinPath(conversionFolder, "cp932-alias.txt");
  const cp932AliasBytes = Uint8Array.from([0xfa, 0x4a, 0x0d, 0x0a]);
  const utf8BomHost = vscode.Uri.joinPath(conversionFolder, "utf8bom-host.txt");
  const utf8BomBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("日本語\r\n")]);
  await writeObserved(cp932AliasHost, cp932AliasBytes);
  await writeObserved(utf8BomHost, utf8BomBytes);
  picks.push(
    { title: "Select Target Format", label: "Line endings only → LF" },
    { title: "Conversion candidates", all: true },
  );
  confirmations.push("Convert");
  assert.equal(await command("convertFolder", conversionFolder), true);
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(cp932AliasHost)),
    Buffer.from([0xfa, 0x4a, 0x0a]),
  );
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(utf8BomHost)),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("日本語\n")]),
  );
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(target)), Buffer.from(original));
  confirmations.push("Undo");
  assert.equal(await command("undoLastConversion"), true);
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(cp932AliasHost)),
    Buffer.from(cp932AliasBytes),
  );
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(utf8BomHost)), utf8BomBytes);

  const bomEditor = await vscode.window.showTextDocument(
    await vscode.workspace.openTextDocument(utf8BomHost),
    { preview: false },
  );
  picks.push(
    { title: "utf8bom-host.txt", label: "$(replace) Convert and Save Encoding / Line Endings..." },
    { title: "Select Target Format", label: "UTF-8" },
  );
  await command("inspectActiveFile");
  assert.equal(picks.length, 0);
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(utf8BomHost)),
    Buffer.from("日本語\r\n"),
  );
  assert.equal(bomEditor.document.isClosed, false);
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await waitFor(
    () =>
      vscode.window.visibleTextEditors.every(
        (editor) => editor.document.uri.toString() !== utf8BomHost.toString(),
      ),
    () => "utf8bom-host.txt が閉じられません",
  );
  await vscode.workspace.fs.delete(cp932AliasHost);
  await vscode.workspace.fs.delete(utf8BomHost);

  assert.ok(await readBackupResource(target, original.length));
  assert.ok(await readBackupResource(target.with({ scheme: "vscode-userdata" }), original.length));
  assert.equal(await readBackupResource(target, original.length - 1), undefined);
  assert.equal(
    await readBackupResource(
      target.with({ scheme: "vscode-userdata", authority: "remote" }),
      original.length,
    ),
    undefined,
  );
  assert.equal(await readBackupResource(target.with({ scheme: "unknown" }), original.length), undefined);
}

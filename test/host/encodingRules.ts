import assert from "node:assert/strict";
import * as vscode from "vscode";
import {
  picks,
  errors,
  expectedErrors,
  notices,
  statusItems,
  decorationProviders,
} from "./hostDriver.js";
import { command, waitFor, withObservedFileChange, writeObserved, documentOf } from "./actions.js";

export async function verifyEncodingRules(
  plain: vscode.WorkspaceFolder,
  plainConfig: vscode.WorkspaceConfiguration,
): Promise<void> {
  console.log("Host phase: folder-encoding-and-default-auto-reopen");
  const originalRules = plainConfig.get<unknown[]>("rules") ?? [];
  const legacyFolder = vscode.Uri.joinPath(plain.uri, "legacy");
  await vscode.workspace.fs.createDirectory(legacyFolder);
  const legacyFile = vscode.Uri.joinPath(legacyFolder, "Main.java");
  const legacyBytes = await vscode.workspace.encode("// 日本語\r\n", { encoding: "shiftjis" });
  await writeObserved(legacyFile, legacyBytes);
  picks.push({ title: "Encoding for legacy", label: "Shift JIS / CP932" });
  assert.equal(await command("configureFolder", legacyFolder), true);
  const decorationCancellation = new vscode.CancellationTokenSource();
  const decoration = await decorationProviders[0]?.provideFileDecoration(
    legacyFolder,
    decorationCancellation.token,
  );
  const inheritedFileDecoration = await decorationProviders[0]?.provideFileDecoration(
    legacyFile,
    decorationCancellation.token,
  );
  const globFileDecoration = await decorationProviders[0]?.provideFileDecoration(
    vscode.Uri.joinPath(plain.uri, "check.txt"),
    decorationCancellation.token,
  );
  decorationCancellation.dispose();
  assert.equal(decoration?.badge, "SJ");
  assert.equal(decoration?.color, undefined);
  assert.match(String(decoration?.tooltip), /Folder rule: Shift JIS \/ CP932/);
  assert.equal(inheritedFileDecoration, undefined);
  assert.equal(globFileDecoration?.badge, "U8");
  assert.equal(globFileDecoration?.color, undefined);

  // Default autoReopen=true automatically reopens ruled files without extra configuration!
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(legacyFile));
  await waitFor(
    () =>
      documentOf(legacyFile)?.encoding === "shiftjis" &&
      documentOf(legacyFile)?.lineAt(0).text === "// 日本語",
    () => "Folder rule was not automatically applied in regular editor",
  );
  await waitFor(
    () =>
      statusItems.some(
        (item) =>
          item.text === "$(symbol-text) Shift JIS / CP932" &&
          String(item.tooltip).includes("Source: plain / legacy/**"),
      ),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  assert.deepEqual(await vscode.workspace.fs.readFile(legacyFile), legacyBytes);

  const utf8Exception = vscode.Uri.joinPath(legacyFolder, "Utf8Exception.java");
  const originalUtf8 = "// 日本語\r\nclass Example {}\r\n";
  await writeObserved(utf8Exception, Buffer.from(originalUtf8));
  const utf8Document = await vscode.workspace.openTextDocument(utf8Exception);
  await vscode.window.showTextDocument(utf8Document);
  await waitFor(
    () =>
      notices.some(
        (notice) =>
          notice.includes("Utf8Exception.java") && notice.includes("keeping the current encoding"),
      ),
    () => "Mismatch between rule and saved bytes was not notified",
  );
  assert.equal(utf8Document.encoding, "utf8");
  assert.equal(utf8Document.getText(), originalUtf8);
  const utf8Edit = new vscode.WorkspaceEdit();
  utf8Edit.insert(utf8Exception, new vscode.Position(1, 0), "// edited\r\n");
  assert.ok(await vscode.workspace.applyEdit(utf8Edit));
  expectedErrors.push(
    "Save warning: Utf8Exception.java is open as UTF-8, while the configured encoding rule is Shift JIS / CP932.",
  );
  await withObservedFileChange(utf8Exception, async () => {
    assert.ok(await utf8Document.save());
  });
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(utf8Exception)),
    Buffer.from("// 日本語\r\n// edited\r\nclass Example {}\r\n"),
  );

  // Removing folder rule directly via configureFolder clears badge
  picks.push({
    title: "Encoding for legacy",
    label: "$(trash) Remove encoding rule for this folder",
  });
  assert.equal(await command("configureFolder", legacyFolder), true);
  const clearedCancellation = new vscode.CancellationTokenSource();
  const clearedDecoration = await decorationProviders[0]?.provideFileDecoration(
    legacyFolder,
    clearedCancellation.token,
  );
  clearedCancellation.dispose();
  assert.equal(clearedDecoration, undefined);
  await plainConfig.update("rules", originalRules, vscode.ConfigurationTarget.WorkspaceFolder);

  console.log("Host phase: unruled-editor-default-auto-reopen");
  const unruledAuto = vscode.Uri.joinPath(plain.uri, "unruled-auto.dat");
  await writeObserved(unruledAuto, legacyBytes);
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(unruledAuto), {
    preview: false,
  });
  await waitFor(
    () =>
      documentOf(unruledAuto)?.encoding === "shiftjis" &&
      documentOf(unruledAuto)?.lineAt(0).text === "// 日本語",
    () => "Default autoReopen did not reopen unruled Shift JIS file",
  );
  await waitFor(
    () =>
      statusItems.some((item) => item.text === "$(symbol-text) Shift JIS / CP932"),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await waitFor(
    () => vscode.window.visibleTextEditors.length === 0,
    () => "Editors did not close cleanly",
  );
  await vscode.workspace.fs.delete(unruledAuto);

  assert.deepEqual(errors, []);
}

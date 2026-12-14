import assert from "node:assert/strict";
import * as vscode from "vscode";
import { picks, nonModalResponses, errors, notices, statusItems } from "./hostDriver.js";
import { command, waitFor, writeObserved, documentOf } from "./actions.js";

export interface GitExtension {
  getAPI(version: 1): {
    git: { path: string };
    toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
    getRepository(uri: vscode.Uri): {
      status(): Promise<void>;
      state: { workingTreeChanges: readonly { uri: vscode.Uri }[] };
    } | null;
  };
}

type GitApi = ReturnType<GitExtension["getAPI"]>;

const visibleDocumentOf = (uri: vscode.Uri): vscode.TextDocument | undefined =>
  vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === uri.toString())
    ?.document;

const comparisonDiagnostics = (label: string, leftUri: vscode.Uri, rightUri: vscode.Uri): string =>
  JSON.stringify({
    label,
    activeTab: vscode.window.tabGroups.activeTabGroup.activeTab?.label,
    left: documentOf(leftUri)?.encoding,
    right: documentOf(rightUri)?.encoding,
    visibleLeft: visibleDocumentOf(leftUri)?.encoding,
    visibleRight: visibleDocumentOf(rightUri)?.encoding,
  });

const sjisWork = Uint8Array.from([
  0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x83, 0x65, 0x83, 0x58, 0x83, 0x67, 0x0a,
]);

export async function verifyGitComparisons(
  tracked: vscode.WorkspaceFolder,
  gitApi: GitApi,
): Promise<void> {
  await verifyDiffReopen(tracked, gitApi);
  const commits = await verifyShiftJisDiffs(tracked, gitApi);
  await verifyMultiDiff(tracked, gitApi, commits);
  await verifyDirtyComparison(tracked, gitApi);
}

async function verifyDiffReopen(tracked: vscode.WorkspaceFolder, gitApi: GitApi): Promise<void> {
  console.log("Host phase: git-diff-reopen");
  const changed = vscode.Uri.joinPath(tracked.uri, "history.txt");
  await writeObserved(changed, Buffer.from("履歴更新\r\n", "utf8"));
  const headUri = gitApi.toGitUri(changed, "HEAD");
  await vscode.workspace.openTextDocument(headUri);
  await vscode.workspace.openTextDocument(changed, { encoding: "utf16le" });
  await vscode.commands.executeCommand("vscode.diff", headUri, changed, "文字コード比較テスト", {
    preview: false,
  });
  const bytesBeforeReopen = await vscode.workspace.fs.readFile(changed);
  const sides = () =>
    JSON.stringify({ left: documentOf(headUri)?.encoding, right: documentOf(changed)?.encoding });
  await waitFor(
    () => documentOf(headUri)?.encoding === "utf8" && documentOf(changed)?.encoding === "utf8",
    sides,
  );
  const comparisonTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(comparisonTab?.input instanceof vscode.TabInputTextDiff);
  assert.equal(comparisonTab.input.original.toString(), headUri.toString());
  assert.equal(comparisonTab.input.modified.toString(), changed.toString());
  await waitFor(
    () =>
      statusItems.some(
        (item) => /Left \(Git\):.*Right \(Working\):/.test(item.text) && item.text.includes("$(symbol-text)"),
      ),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  picks.push({ title: "history.txt", cancel: true });
  await command("inspectActiveFile");
  assert.equal(picks.length, 0);
  assert.deepEqual(await vscode.workspace.fs.readFile(changed), bytesBeforeReopen);
  assert.deepEqual(nonModalResponses, []);
}

async function verifyShiftJisDiffs(tracked: vscode.WorkspaceFolder, gitApi: GitApi) {
  console.log("Host phase: git-diff-shiftjis");
  const withRule = vscode.Uri.joinPath(tracked.uri, "sjis-rule.dat");
  const withoutRule = vscode.Uri.joinPath(tracked.uri, "sjis-open.dat");
  const trackedConfig = vscode.workspace.getConfiguration("autoEncoding", tracked.uri);
  const previousRules = trackedConfig.get<unknown[]>("rules") ?? [];
  await writeObserved(withRule, sjisWork);
  await writeObserved(withoutRule, sjisWork);

  await trackedConfig.update(
    "rules",
    [{ pattern: "sjis-rule.dat", encoding: "shiftjis" }, ...previousRules],
    vscode.ConfigurationTarget.WorkspaceFolder,
  );
  const ruleHead = gitApi.toGitUri(withRule, "HEAD");
  await vscode.commands.executeCommand("vscode.diff", ruleHead, withRule, "Shift JIS ルール比較", {
    preview: false,
  });
  await waitFor(
    () =>
      visibleDocumentOf(ruleHead)?.encoding === "shiftjis" &&
      visibleDocumentOf(withRule)?.encoding === "shiftjis",
    () => comparisonDiagnostics("Shift JIS ルール比較", ruleHead, withRule),
  );
  assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "Shift JIS ルール比較");
  await waitFor(
    () =>
      !!visibleDocumentOf(ruleHead)?.getText().includes("日本語") &&
      !!visibleDocumentOf(withRule)?.getText().includes("日本語テスト"),
    () =>
      `Git側が文字化けしています: ${visibleDocumentOf(ruleHead)?.getText()} / ${visibleDocumentOf(withRule)?.getText()}`,
  );
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(withRule)), Buffer.from(sjisWork));

  await vscode.workspace.openTextDocument(withoutRule, { encoding: "shiftjis" });
  const openHead = gitApi.toGitUri(withoutRule, "HEAD");
  await vscode.commands.executeCommand(
    "vscode.diff",
    openHead,
    withoutRule,
    "Shift JIS 開き直し比較",
    { preview: false },
  );
  await waitFor(
    () =>
      visibleDocumentOf(openHead)?.encoding === "shiftjis" &&
      visibleDocumentOf(withoutRule)?.encoding === "shiftjis",
    () => comparisonDiagnostics("Shift JIS 開き直し比較", openHead, withoutRule),
  );
  assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "Shift JIS 開き直し比較");
  await waitFor(
    () => !!visibleDocumentOf(openHead)?.getText().includes("日本語"),
    () => `Git側が文字化けしています: ${visibleDocumentOf(openHead)?.getText()}`,
  );
  await waitFor(
    () =>
      statusItems.some(
        (item) =>
          item.text ===
          "$(symbol-text) Left (Git): Shift JIS / CP932 / Right (Working): Shift JIS / CP932",
      ),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(withoutRule)),
    Buffer.from(sjisWork),
  );

  const autoWork = vscode.Uri.joinPath(tracked.uri, "sjis-auto-work.dat");
  await writeObserved(autoWork, sjisWork);
  assert.equal(documentOf(autoWork), undefined);
  const autoWorkHead = gitApi.toGitUri(autoWork, "HEAD");
  await vscode.commands.executeCommand(
    "vscode.diff",
    autoWorkHead,
    autoWork,
    "Shift JIS 自動判定比較",
    { preview: false },
  );
  await waitFor(
    () =>
      visibleDocumentOf(autoWorkHead)?.encoding === "shiftjis" &&
      visibleDocumentOf(autoWork)?.encoding === "shiftjis",
    () => comparisonDiagnostics("Shift JIS 自動判定比較", autoWorkHead, autoWork),
  );
  assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "Shift JIS 自動判定比較");
  await waitFor(
    () =>
      !!visibleDocumentOf(autoWorkHead)?.getText().includes("日本語") &&
      !!visibleDocumentOf(autoWork)?.getText().includes("日本語テスト"),
    () =>
      `自動判定比較が文字化けしています: ${visibleDocumentOf(autoWorkHead)?.getText()} / ${visibleDocumentOf(autoWork)?.getText()}`,
  );
  assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(autoWork)), Buffer.from(sjisWork));

  const autoCommit = vscode.Uri.joinPath(tracked.uri, "sjis-auto-commit.dat");
  assert.equal(documentOf(autoCommit), undefined);
  const prevCommitUri = gitApi.toGitUri(autoCommit, "HEAD~1");
  const currCommitUri = gitApi.toGitUri(autoCommit, "HEAD");
  await vscode.commands.executeCommand(
    "vscode.diff",
    prevCommitUri,
    currCommitUri,
    "Shift JIS 履歴比較",
    { preview: false },
  );
  await waitFor(
    () =>
      visibleDocumentOf(prevCommitUri)?.encoding === "shiftjis" &&
      visibleDocumentOf(currCommitUri)?.encoding === "shiftjis",
    () => comparisonDiagnostics("Shift JIS 履歴比較", prevCommitUri, currCommitUri),
  );
  assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "Shift JIS 履歴比較");
  await waitFor(
    () =>
      !!visibleDocumentOf(prevCommitUri)?.getText().includes("日本語") &&
      !!visibleDocumentOf(currCommitUri)?.getText().includes("日本語テスト"),
    () =>
      `履歴比較が文字化けしています: ${visibleDocumentOf(prevCommitUri)?.getText()} / ${visibleDocumentOf(currCommitUri)?.getText()}`,
  );

  const deletedFile = vscode.Uri.joinPath(tracked.uri, "sjis-deleted.dat");
  await vscode.workspace.fs.delete(deletedFile);
  const deletedHead = gitApi.toGitUri(deletedFile, "HEAD");
  const openedDeleted = await vscode.workspace.openTextDocument(deletedHead);
  await vscode.window.showTextDocument(openedDeleted, { preview: false });
  await waitFor(
    () => visibleDocumentOf(deletedHead)?.encoding === "shiftjis",
    () =>
      JSON.stringify({
        activeTab: vscode.window.tabGroups.activeTabGroup.activeTab?.label,
        encoding: documentOf(deletedHead)?.encoding,
        visibleEncoding: visibleDocumentOf(deletedHead)?.encoding,
      }),
  );
  await waitFor(
    () => !!visibleDocumentOf(deletedHead)?.getText().includes("日本語"),
    () => `単体Git表示が文字化けしています: ${visibleDocumentOf(deletedHead)?.getText()}`,
  );
  await waitFor(
    () => statusItems.some((item) => item.text === "$(symbol-text) Git: Shift JIS / CP932"),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  picks.push(
    { title: "sjis-deleted.dat", label: "$(pin) Set Encoding Rule for This File" },
    { title: "Encoding for sjis-deleted.dat", label: "Shift JIS / CP932" },
  );
  await command("inspectActiveFile");
  assert.equal(picks.length, 0);
  assert.ok(
    (
      vscode.workspace
        .getConfiguration("autoEncoding", tracked.uri)
        .get<{ pattern: string; encoding: string }[]>("rules") ?? []
    ).some((entry) => entry.pattern === "sjis-deleted.dat" && entry.encoding === "shiftjis"),
  );

  await trackedConfig.update("rules", previousRules, vscode.ConfigurationTarget.WorkspaceFolder);
  assert.deepEqual(errors, []);
  return { prevCommitUri, currCommitUri };
}

async function verifyMultiDiff(
  tracked: vscode.WorkspaceFolder,
  gitApi: GitApi,
  commits: Awaited<ReturnType<typeof verifyShiftJisDiffs>>,
): Promise<void> {
  const { prevCommitUri, currCommitUri } = commits;
  console.log("Host phase: multi-diff-mixed-encodings");
  const mdUtf8 = vscode.Uri.joinPath(tracked.uri, "md-utf8.dat");
  const mdSjis = vscode.Uri.joinPath(tracked.uri, "legacy", "md-sjis.dat");
  const mdEucjp = vscode.Uri.joinPath(tracked.uri, "md-eucjp.dat");
  const mdTied = vscode.Uri.joinPath(tracked.uri, "md-tied.dat");
  const eucWork = Uint8Array.from([
    0xc6, 0xfc, 0xcb, 0xdc, 0xb8, 0xec, 0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8, 0x0a,
  ]);
  const tiedWork = Uint8Array.from([0xe0, 0xe8, 0xe0, 0xe8, 0x0a, 0x21, 0x0a]);
  await writeObserved(mdUtf8, Buffer.from("日本語テスト\n", "utf8"));
  await writeObserved(mdSjis, sjisWork);
  await writeObserved(mdEucjp, eucWork);
  await writeObserved(mdTied, tiedWork);
  const mdUtf8Head = gitApi.toGitUri(mdUtf8, "HEAD");
  const mdSjisHead = gitApi.toGitUri(mdSjis, "HEAD");
  const mdEucjpHead = gitApi.toGitUri(mdEucjp, "HEAD");
  const mdTiedHead = gitApi.toGitUri(mdTied, "HEAD");
  const noticesBeforeMultiDiff = notices.length;
  const hasExpectedText = (uri: vscode.Uri) =>
    visibleDocumentOf(uri)?.getText().includes("日本語テスト") === true;

  await vscode.commands.executeCommand("_workbench.openMultiDiffEditor", {
    title: "Mixed Encoding Multi-Diff",
    resources: [
      { originalUri: mdUtf8Head, modifiedUri: mdUtf8 },
      { originalUri: mdSjisHead, modifiedUri: mdSjis },
      { originalUri: mdEucjpHead, modifiedUri: mdEucjp },
      { originalUri: mdTiedHead, modifiedUri: mdTied },
      { originalUri: prevCommitUri, modifiedUri: currCommitUri },
    ],
  });
  await waitFor(
    () =>
      visibleDocumentOf(mdUtf8)?.encoding === "utf8" &&
      visibleDocumentOf(mdSjisHead)?.encoding === "shiftjis" &&
      visibleDocumentOf(mdSjis)?.encoding === "shiftjis" &&
      visibleDocumentOf(mdEucjpHead)?.encoding === "eucjp" &&
      visibleDocumentOf(mdEucjp)?.encoding === "eucjp" &&
      hasExpectedText(mdSjis) &&
      hasExpectedText(mdEucjp) &&
      visibleDocumentOf(prevCommitUri)?.encoding === "shiftjis" &&
      visibleDocumentOf(currCommitUri)?.encoding === "shiftjis",
    () =>
      JSON.stringify({
        utf8: visibleDocumentOf(mdUtf8)?.encoding,
        sjisLeft: visibleDocumentOf(mdSjisHead)?.encoding,
        sjisRight: visibleDocumentOf(mdSjis)?.encoding,
        eucLeft: visibleDocumentOf(mdEucjpHead)?.encoding,
        eucRight: visibleDocumentOf(mdEucjp)?.encoding,
        sjisTextReady: hasExpectedText(mdSjis),
        eucTextReady: hasExpectedText(mdEucjp),
        tiedLeft: visibleDocumentOf(mdTiedHead)?.encoding,
        tiedRight: visibleDocumentOf(mdTied)?.encoding,
      }),
  );
  assert.ok(visibleDocumentOf(mdSjis)?.getText().includes("日本語テスト"));
  assert.ok(visibleDocumentOf(mdEucjp)?.getText().includes("日本語テスト"));
  await waitFor(
    () =>
      vscode.languages
        .getDiagnostics(mdTied)
        .some((diag) => diag.source === "Auto Encoding" && /Candidates:/.test(diag.message)),
    () => JSON.stringify(vscode.languages.getDiagnostics(mdTied).map((d) => d.message)),
  );
  await waitFor(
    () =>
      statusItems.some(
        (item) =>
          item.text.includes("$(warning)") &&
          /\bmd-(?:utf8|sjis|eucjp)\.dat\b/.test(item.text) &&
          item.text.includes("+1 warning") &&
          item.text.includes("3 encodings"),
      ),
    () => JSON.stringify(statusItems.map((item) => item.text)),
  );
  assert.equal(notices.length, noticesBeforeMultiDiff);

  const activeMultiDiffTitle =
    statusItems
      .map((item) => /\b(md-(?:utf8|sjis|eucjp)\.dat)\b/.exec(item.text)?.[1])
      .find((name): name is string => Boolean(name)) ?? "md-eucjp.dat";
  picks.push(
    {
      title: activeMultiDiffTitle,
      label: "$(files) Switch File in Multi-File Diff (1 needing attention / 5 files)",
    },
    {
      title: "Select File in Multi-File Diff (5 files)",
      label: "$(warning) md-tied.dat",
    },
    {
      title: "md-tied.dat",
      label: "$(sparkle) Candidate: Reopen as Shift JIS / CP932",
    },
  );
  await command("inspectActiveFile");
  assert.equal(picks.length, 0);
  await waitFor(
    () =>
      visibleDocumentOf(mdTiedHead)?.encoding === "shiftjis" &&
      visibleDocumentOf(mdTied)?.encoding === "shiftjis",
    () =>
      JSON.stringify({
        tiedLeft: visibleDocumentOf(mdTiedHead)?.encoding,
        tiedRight: visibleDocumentOf(mdTied)?.encoding,
      }),
  );
  const trackedSettings = vscode.workspace.getConfiguration("autoEncoding", tracked.uri);
  const savedRules = trackedSettings.get<unknown[]>("rules") ?? [];
  const originalBytes = await vscode.workspace.fs.readFile(mdSjis);
  try {
    picks.push(
      { title: "md-sjis.dat", label: "$(folder) Set Encoding Rule for This Folder" },
      { title: "Encoding for legacy", label: "Shift JIS / CP932" },
    );
    await command("inspectActiveFile", mdSjisHead);
    assert.equal(picks.length, 0);
    const rules = vscode.workspace.getConfiguration("autoEncoding", tracked.uri)
      .get<{ pattern: string; encoding: string }[]>("rules");
    assert.ok(rules?.some((rule) => rule.pattern === "legacy/**" && rule.encoding === "shiftjis"));
    assert.deepEqual(rules?.filter((rule) => rule.pattern !== "legacy/**"), savedRules);
    assert.equal(visibleDocumentOf(mdSjisHead)?.encoding, "shiftjis");
    assert.equal(visibleDocumentOf(mdSjis)?.encoding, "shiftjis");
    assert.equal(visibleDocumentOf(mdEucjp)?.encoding, "eucjp");
    assert.deepEqual(await vscode.workspace.fs.readFile(mdSjis), originalBytes);
  } finally {
    await trackedSettings.update("rules", savedRules, vscode.ConfigurationTarget.WorkspaceFolder);
  }
  const multiDiffTabInput = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(
    multiDiffTabInput && typeof multiDiffTabInput === "object" && "textDiffs" in multiDiffTabInput,
    "Reopening a multi-diff file must keep the Multi-Diff tab active",
  );
  assert.deepEqual(errors, []);
}

async function verifyDirtyComparison(tracked: vscode.WorkspaceFolder, scmApi: GitApi): Promise<void> {
  console.log("Host phase: git-scm-shiftjis-dirty");
  const repository = scmApi.getRepository(tracked.uri);
  assert.ok(repository, "VS CodeのGitリポジトリが見つかりません");
  for (const name of ["CanonicalComparison.java", "LegacyComparison.java"]) {
    const uri = vscode.Uri.joinPath(tracked.uri, name);
    const committed = await vscode.workspace.fs.readFile(uri);
    const saved = Buffer.concat([committed, Buffer.from("// saved change\r\n")]);
    await writeObserved(uri, saved);
    const working = await vscode.workspace.openTextDocument(uri, { encoding: "shiftjis" });
    assert.equal(working.lineAt(0).text, "// 日本語≒");
    assert.equal(working.eol, vscode.EndOfLine.CRLF);
    const edit = new vscode.WorkspaceEdit();
    const unsaved = "// unsaved change\r\n";
    edit.insert(uri, working.positionAt(working.getText().length), unsaved);
    const expectedText = working.getText() + unsaved;
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(working.isDirty);

    await repository.status();
    await waitFor(
      () =>
        repository.state.workingTreeChanges.some(
          (change) => change.uri.toString() === uri.toString(),
        ),
      () => `SCMの作業ツリーに ${name} が見つかりません`,
    );
    await vscode.commands.executeCommand("git.openChange", uri);
    const activeDiff = () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputTextDiff &&
        input.modified.toString() === uri.toString()
        ? input
        : undefined;
    };
    await waitFor(
      () => activeDiff()?.original.scheme === "git",
      () => `SCM比較を開けませんでした: ${name}`,
    );
    const originalSide = activeDiff()?.original;
    assert.ok(originalSide);
    await waitFor(
      () =>
        documentOf(originalSide)?.encoding === "shiftjis" &&
        documentOf(originalSide)?.lineAt(0).text === "// 日本語≒",
      () => `SCM比較のGit側が文字化けしています: ${name} (${documentOf(originalSide)?.encoding})`,
    );
    assert.equal(activeDiff()?.original.toString(), originalSide.toString());
    assert.equal(working.encoding, "shiftjis");
    assert.ok(working.isDirty);
    assert.equal(working.getText(), expectedText);
    assert.deepEqual(Buffer.from(await vscode.workspace.fs.readFile(uri)), saved);
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(originalSide)),
      Buffer.from(committed),
    );
  }
}

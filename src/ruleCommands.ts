import * as path from "node:path";
import * as vscode from "vscode";
import type { SerialTaskQueue } from "./coalescingTask.js";
import { t } from "./l10n.js";
import {
  ENCODINGS,
  encodingInfo,
  findFileRegistration,
  findFolderRegistration,
  type EncodingRule,
  findMatchingRule,
  patternForFile,
  patternForFolder,
  sanitizeRules,
} from "./rules.js";
import type { EncodingDecorationProvider } from "./ruleDecorations.js";
import {
  RULES_SETTING,
  configurationFor,
  fileUriForResource,
  getRules,
  relativePathFor,
} from "./workspaceRules.js";

function detectCurrentEncoding(
  suppliedUri: vscode.Uri,
  targetUri: vscode.Uri,
  fileOnly: boolean,
): string | undefined {
  const docs = vscode.workspace.textDocuments ?? [];
  const direct =
    docs.find((entry) => entry.uri.toString() === suppliedUri.toString()) ??
    docs.find((entry) => entry.uri.toString() === targetUri.toString());
  if (direct) return direct.encoding;
  const active = vscode.window.activeTextEditor?.document;
  if (!active) return undefined;
  const activeFile = fileUriForResource(active.uri);
  if (fileOnly) return activeFile.toString() === targetUri.toString() ? active.encoding : undefined;
  const inside = path.relative(targetUri.fsPath, activeFile.fsPath);
  return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)
    ? active.encoding
    : undefined;
}

let configuring = false;

export async function configureFolder(
  uri: vscode.Uri | undefined,
  decorations: EncodingDecorationProvider,
  queue: SerialTaskQueue,
  fileOnly = false,
): Promise<boolean> {
  if (configuring) return false;
  configuring = true;
  try {
    return await configureTarget(uri, decorations, queue, fileOnly);
  } finally {
    configuring = false;
  }
}

type RuleChoice = vscode.QuickPickItem & (
  | { readonly action: "set"; readonly encoding: string }
  | { readonly action: "remove" }
);

async function resolveRuleTarget(suppliedUri: vscode.Uri | undefined, fileOnly: boolean) {
  let uri = suppliedUri;
  if (!uri) {
    const selected = await vscode.window.showOpenDialog({
      canSelectFiles: fileOnly,
      canSelectFolders: !fileOnly,
      canSelectMany: false,
      openLabel: t("Set Encoding"),
      title: fileOnly ? t("Select a file to configure") : t("Select a folder to configure"),
    });
    uri = selected?.[0];
  }
  if (!uri) {
    return undefined;
  }

  if (fileOnly && uri.scheme !== "git") {
    try {
      if ((await vscode.workspace.fs.stat(uri)).type !== vscode.FileType.File) throw new Error();
    } catch {
      void vscode.window.showErrorMessage(t("Please select a regular file."));
      return undefined;
    }
  }
  const targetUri = fileUriForResource(uri);
  const folder = vscode.workspace.getWorkspaceFolder(targetUri);
  if (!folder) {
    void vscode.window.showErrorMessage(t("Please select a folder inside an open workspace."));
    return undefined;
  }
  const relativePath = path.relative(folder.uri.fsPath, targetUri.fsPath);
  const normalizedRelativePath = relativePathFor(targetUri, folder);
  if (
    normalizedRelativePath === ".." ||
    normalizedRelativePath.startsWith("../") ||
    path.isAbsolute(relativePath)
  ) {
    void vscode.window.showErrorMessage(t("Cannot configure a folder outside the workspace."));
    return undefined;
  }
  if (fileOnly && normalizedRelativePath.length === 0) {
    void vscode.window.showErrorMessage(t("Please select a regular file."));
    return undefined;
  }

  return {
    uri,
    targetUri,
    folder,
    fileOnly,
    displayName: relativePath || folder.name,
    pattern: fileOnly ? patternForFile(relativePath) : patternForFolder(relativePath),
    normalizedRelativePath,
    findRegistration: fileOnly ? findFileRegistration : findFolderRegistration,
  };
}

type RuleTarget = NonNullable<Awaited<ReturnType<typeof resolveRuleTarget>>>;

async function pickRule(target: RuleTarget): Promise<RuleChoice | undefined> {
  const { folder, fileOnly, uri, targetUri, displayName, normalizedRelativePath, findRegistration } =
    target;
  const registered = findRegistration(getRules(folder), normalizedRelativePath);
  const preferred = registered?.encoding ?? detectCurrentEncoding(uri, targetUri, fileOnly);
  const preferredInfo = preferred
    ? ENCODINGS.find((encoding) => encoding.id === preferred)
    : undefined;
  const ordered = preferredInfo
    ? [
        preferredInfo,
        ...ENCODINGS.filter((encoding) => encoding.id !== preferredInfo.id),
      ]
    : ENCODINGS;

  const items: RuleChoice[] = ordered.map((encoding) => ({
    action: "set",
    label: encoding.label,
    description:
      encoding.id === preferred
        ? registered
          ? t("{0} · Current rule", encoding.id)
          : t("{0} · Current encoding", encoding.id)
        : encoding.id,
    encoding: encoding.id,
  }));
  if (registered) {
    items.push({
      action: "remove",
      label: fileOnly
        ? t("$(trash) Remove encoding rule for this file")
        : t("$(trash) Remove encoding rule for this folder"),
      description: t("Current rule: {0}", encodingInfo(registered.encoding).label),
    });
  }

  return vscode.window.showQuickPick(items, {
    title: registered
      ? t("Encoding for {0} (Rule: {1})", displayName, encodingInfo(registered.encoding).label)
      : t("Encoding for {0}", displayName),
    placeHolder: fileOnly
      ? t("Select the encoding to apply only to this file")
      : t("Select the encoding to use for files under this folder"),
  });
}

function folderPrefix(pattern: string): string | undefined {
  const suffix = pattern.endsWith("**/*") ? "**/*" : "**";
  if (pattern === suffix) return "";
  if (!pattern.endsWith(`/${suffix}`)) return undefined;
  const prefix = pattern.slice(0, -suffix.length);
  return process.platform === "linux" ? prefix : prefix.toLowerCase();
}

function folderPosition(rules: readonly EncodingRule[], pattern: string, index: number): number {
  const prefix = folderPrefix(pattern);
  if (prefix === undefined) return Math.max(index, 0);
  let position = Math.max(index, 0);
  for (const [i, rule] of rules.entries()) {
    const other = folderPrefix(rule.pattern);
    if (other === undefined || other === prefix) continue;
    if (prefix.startsWith(other)) return index < 0 ? position : Math.min(i, index);
    if (index < 0 && other.startsWith(prefix)) position = i + 1;
  }
  return position;
}

async function saveRuleChoice(target: RuleTarget, choice: RuleChoice): Promise<void> {
  const { folder, normalizedRelativePath, pattern, findRegistration } = target;
  const rules = [...getRules(folder, true)];
  const existing = findRegistration(rules, normalizedRelativePath);
  if (choice.action === "remove") {
    if (!existing) return;
    rules.splice(rules.indexOf(existing), 1);
  } else {
    const index = existing ? rules.indexOf(existing) : -1;
    const position = target.fileOnly
      ? Math.max(index, 0)
      : folderPosition(rules, pattern, index);
    if (existing) rules.splice(index, 1);
    rules.splice(position, 0, { pattern: existing?.pattern ?? pattern, encoding: choice.encoding });
  }
  sanitizeRules(rules);
  await configurationFor(folder.uri).update(
    RULES_SETTING,
    rules,
    vscode.ConfigurationTarget.WorkspaceFolder,
  );
}

async function configureTarget(
  suppliedUri: vscode.Uri | undefined,
  decorationProvider: EncodingDecorationProvider,
  settingsQueue: SerialTaskQueue,
  fileOnly = false,
): Promise<boolean> {
  const target = await resolveRuleTarget(suppliedUri, fileOnly);
  if (!target) return false;
  const choice = await pickRule(target);
  if (!choice || (choice.action === "set" && !choice.encoding)) return false;

  await settingsQueue.run(() => saveRuleChoice(target, choice));
  decorationProvider.refresh();
  const targetDisplayName = target.displayName;
  if (choice.action === "remove") {
    void vscode.window.showInformationMessage(
      fileOnly
        ? t("Removed encoding rule for {0}.", targetDisplayName)
        : t("Removed encoding rule under {0}.", targetDisplayName),
    );
    return true;
  }
  if (fileOnly) {
    const rules = getRules(target.folder, true);
    const effective = findMatchingRule(rules, target.normalizedRelativePath);
    const registered = target.findRegistration(rules, target.normalizedRelativePath);
    if (effective && registered && effective.rule !== registered) {
      void vscode.window.showWarningMessage(
        t(
          "Saved {0} as {1}, but the earlier rule {2} takes precedence. The effective encoding is {3}.",
          targetDisplayName,
          choice.label,
          effective.rule.pattern,
          encodingInfo(effective.rule.encoding).label,
        ),
      );
      return true;
    }
  }
  void vscode.window.showInformationMessage(
    fileOnly
      ? t("Registered {0} as {1}.", targetDisplayName, choice.label)
      : t("Registered files under {0} as {1}.", targetDisplayName, choice.label),
  );
  return true;
}

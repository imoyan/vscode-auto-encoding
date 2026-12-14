import { localChoice, localTarget, previewLocalSnapshot } from "./editorEncodingLocalSnapshot.js";
import { openSnapshot, snapshotChoice, snapshotPlan } from "./editorEncodingSnapshot.js";
import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ENCODINGS, findFolderRegistration } from "./rules.js";
import { resolveRule, fileUriForResource, clearWorkspaceRuleCache, getRules, relativePathFor } from "./workspaceRules.js";
import {
  type ActiveComparison,
  clearAutoReopenFailure,
  clearCleanFileEncodingInspections,
  clearEncodingDetectionCache,
  clearFileEncodingInspection,
  findDocument,
  isReopenableScheme,
  manualSides,
  sameEncoding,
} from "./editorEncodingState.js";
import {
  activeComparison,
  activeComparisonDocument,
  activeMultiDiffComparisons,
  comparisonLabel,
  loadedMultiDiffComparisons,
  sameComparison,
  sideName,
  visibleEmbeddedComparisons,
} from "./editorEncodingComparisonViews.js";
import { comparisonDisplayName, evaluateComparisonHealth } from "./editorEncodingComparisonStatus.js";
import { resolveSingleSide } from "./editorEncodingComparison.js";
import { inspectFileDocument } from "./editorEncodingDetection.js";
import {
  reopenComparisonManually,
  reopenComparisonToExpectation,
  reopenWithEncoding,
  reopenWithExpectedEncoding,
} from "./editorEncodingReopen.js";
import {
  type InspectAction,
  pickInspectionAction,
  REOPEN_NOTE,
  candidateTargetsFor,
} from "./editorEncodingInspectionMenu.js";

const MULTI_DIFF_SOURCE_SCHEMES = new Set([
  "changes-multi-diff-source",
  "multi-diff-editor",
  "scm-multi-diff-source",
  "chat-editing-multi-diff-source",
]);

function isMultiDiffSourceScheme(scheme: string): boolean {
  return MULTI_DIFF_SOURCE_SCHEMES.has(scheme) || scheme.endsWith("-agent-session-projection");
}

function pickBestComparison(
  comparisons: readonly ActiveComparison[],
): ActiveComparison | undefined {
  if (comparisons.length === 0) return undefined;
  const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
  if (activeUri) {
    const focused = comparisons.find(
      (diff) => diff.original.toString() === activeUri || diff.modified.toString() === activeUri,
    );
    if (focused) return focused;
  }
  const visibleUris = new Set(
    (vscode.window.visibleTextEditors ?? []).map((editor) => editor.document.uri.toString()),
  );
  const visible = comparisons.find(
    (diff) =>
      visibleUris.has(diff.original.toString()) || visibleUris.has(diff.modified.toString()),
  );
  if (visible) return visible;
  const loaded = comparisons.find((diff) =>
    Boolean(findDocument(diff.modified) ?? findDocument(diff.original)),
  );
  return loaded ?? comparisons[0];
}

function isComparisonTarget(target: vscode.Uri | ActiveComparison): target is ActiveComparison {
  return "original" in target && "modified" in target;
}

function resolveInspectTarget(
  target: vscode.Uri | ActiveComparison | undefined,
  multiDiffs: readonly ActiveComparison[],
): {
  readonly comparison: ActiveComparison | undefined;
  readonly document: vscode.TextDocument | undefined;
  readonly multiDiffs: readonly ActiveComparison[];
} {
  if (target && isComparisonTarget(target)) {
    const effectiveMultiDiffs =
      target.multiDiff && !multiDiffs.some((entry) => sameComparison(entry, target))
        ? (() => {
            const embedded = visibleEmbeddedComparisons();
            return embedded.some((entry) => sameComparison(entry, target)) ? embedded : multiDiffs;
          })()
        : multiDiffs;
    return {
      comparison: target,
      document: findDocument(target.modified) ?? findDocument(target.original),
      multiDiffs: effectiveMultiDiffs,
    };
  }
  if (target) {
    if (isMultiDiffSourceScheme(target.scheme)) {
      const embedded = visibleEmbeddedComparisons();
      const effectiveMultiDiffs = embedded.length > 0 ? embedded : multiDiffs;
      const chosen = pickBestComparison(effectiveMultiDiffs);
      if (chosen) {
        return {
          comparison: chosen,
          document: findDocument(chosen.modified) ?? findDocument(chosen.original),
          multiDiffs: effectiveMultiDiffs,
        };
      }
    }
    const targetKey = target.toString();
    const matchedMulti = multiDiffs.find(
      (entry) =>
        entry.original.toString() === targetKey || entry.modified.toString() === targetKey,
    );
    if (matchedMulti) {
      return {
        comparison: matchedMulti,
        document:
          findDocument(target) ??
          findDocument(matchedMulti.modified) ??
          findDocument(matchedMulti.original),
        multiDiffs,
      };
    }
    const current = activeComparison();
    if (
      current &&
      (current.original.toString() === targetKey || current.modified.toString() === targetKey)
    ) {
      return {
        comparison: current,
        document:
          findDocument(target) ?? findDocument(current.modified) ?? findDocument(current.original),
        multiDiffs,
      };
    }
    const targetDoc = findDocument(target);
    if (targetDoc) {
      return { comparison: undefined, document: targetDoc, multiDiffs };
    }
  }
  const comparison = activeComparison();
  const document = vscode.window.activeTextEditor?.document ?? activeComparisonDocument();
  return { comparison, document, multiDiffs };
}

async function switchComparison(
  comparison: ActiveComparison,
  effectiveMultiDiffs: readonly ActiveComparison[],
): Promise<void> {
  const switchItems = loadedMultiDiffComparisons(effectiveMultiDiffs, comparison)
    .map((entry) => {
      const health = evaluateComparisonHealth(entry);
      const isCurrent = sameComparison(entry, comparison);
      const fileTarget =
        entry.modified.scheme === "file" || entry.modified.scheme === "git"
          ? fileUriForResource(entry.modified)
          : fileUriForResource(entry.original);
      const folder = vscode.workspace.getWorkspaceFolder?.(fileTarget);
      const relative =
        folder && fileTarget.fsPath
          ? path.relative(folder.uri.fsPath, fileTarget.fsPath).replaceAll(path.sep, "/")
          : undefined;
      const detailParts = [
        relative && !relative.startsWith("../") ? relative : undefined,
        isCurrent ? t("Current") : undefined,
      ].filter((part): part is string => Boolean(part));
      return {
        comparison: entry,
        warn: health.warn,
        isCurrent,
        label: `${health.warn ? "$(warning)" : "$(symbol-text)"} ${comparisonDisplayName(entry)}`,
        description: `${comparisonLabel(entry)}${health.suffix}`,
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
      };
    })
    .sort((a, b) => {
      if (a.warn !== b.warn) return a.warn ? -1 : 1;
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return 0;
    });
  const pickedComparison = await vscode.window.showQuickPick(switchItems, {
    title: t("Select File in Multi-File Diff ({0} files)", switchItems.length),
    placeHolder: t("Select a file to inspect or reopen its encoding without leaving the diff view."),
  });
  if (pickedComparison) {
    await inspectActiveFile(pickedComparison.comparison);
  }
}

async function refreshFolderComparisons(
  folder: vscode.Uri,
  comparisons: readonly ActiveComparison[],
): Promise<void> {
  const workspace = vscode.workspace.getWorkspaceFolder(folder);
  if (!workspace) return;
  const saved = findFolderRegistration(getRules(workspace), relativePathFor(folder, workspace));
  const seen = new Set<string>();
  for (const comparison of comparisons) {
    const items = [];
    for (const uri of [comparison.original, comparison.modified]) {
      if (!isReopenableScheme(uri.scheme) || seen.has(uri.toString())) continue;
      seen.add(uri.toString());
      const doc = findDocument(uri);
      if (!doc || doc.isClosed || doc.isDirty) continue;
      const relative = path.relative(folder.fsPath, fileUriForResource(uri).fsPath);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
      const match = resolveRule(uri);
      if (match?.folder.uri.toString() !== workspace.uri.toString()) continue;
      if (saved && match.rule.pattern !== saved.pattern) continue;
      const side = await resolveSingleSide(uri);
      if (!side.encoding || side.keepCurrentEncoding) continue;
      if (sameEncoding(doc.encoding, side.encoding)) {
        manualSides.delete(uri.toString());
        continue;
      }
      items.push({ uri, encoding: side.encoding, basis: side.basis });
    }
    if (items.length) await reopenComparisonManually(comparison, items, false);
  }
}

async function registerRule(
  action: "registerFile" | "registerFolder",
  document: vscode.TextDocument,
  fileUri: vscode.Uri,
  context: { comparison?: ActiveComparison; multiDiffs: readonly ActiveComparison[] },
): Promise<void> {
  const { comparison, multiDiffs } = context;
  const registerTarget =
    action === "registerFile"
      ? document.uri.scheme === "git"
        ? document.uri
        : fileUri
      : vscode.Uri.file(path.dirname(fileUri.fsPath));
  const saved = await vscode.commands.executeCommand(
    action === "registerFile" ? "autoEncoding.configureFile" : "autoEncoding.configureFolder",
    registerTarget,
  );
  if (saved !== true) return;
  clearWorkspaceRuleCache();
  clearEncodingDetectionCache();
  clearCleanFileEncodingInspections();
  clearAutoReopenFailure();
  if (action === "registerFolder" && comparison) {
    await refreshFolderComparisons(registerTarget, [
      comparison,
      ...loadedMultiDiffComparisons(multiDiffs, comparison),
    ]);
    return;
  }
  const created =
    resolveRule(document.uri) ??
    (comparison
      ? (resolveRule(comparison.modified) ?? resolveRule(comparison.original))
      : undefined);
  if (created) {
    manualSides.delete(document.uri.toString());
    if (comparison) {
      await reopenComparisonToExpectation(comparison, created.rule.encoding);
    } else {
      await reopenWithExpectedEncoding(document, created);
    }
  }
}

async function chooseEncoding(
  action: InspectAction,
  document: vscode.TextDocument,
  comparison: ActiveComparison | undefined,
): Promise<void> {
  const currentEncoding = document.encoding;
  const picked = await vscode.window.showQuickPick(
    ENCODINGS.map((encoding) => ({
      label: encoding.label,
      description: sameEncoding(encoding.id, currentEncoding)
        ? t("{0} · Current encoding", encoding.id)
        : encoding.id,
      encoding: encoding.id,
    })),
    {
      title:
        (action === "original" || action === "modified") && comparison
          ? t("Select Encoding to Reopen {0} (no save)", sideName(comparison, action))
          : t("Select Encoding to Reopen (no save)"),
      placeHolder: REOPEN_NOTE,
    },
  );
  if (!picked) return;
  if ((action === "original" || action === "modified") && comparison) {
    await reopenComparisonManually(
      comparison,
      [{ uri: comparison[action], encoding: picked.encoding }],
      true,
    );
  } else if (comparison) {
    const targets = [comparison.original, comparison.modified]
      .filter((uri) => isReopenableScheme(uri.scheme))
      .map((uri) => ({ uri, encoding: picked.encoding }));
    await reopenComparisonManually(comparison, targets, true);
  } else {
    await reopenWithEncoding(document, picked.encoding, true);
  }
}

export async function inspectActiveFile(target?: vscode.Uri | ActiveComparison): Promise<void> {
  const {
    comparison,
    document,
    multiDiffs: effectiveMultiDiffs,
  } = resolveInspectTarget(target, activeMultiDiffComparisons());
  if (!document) {
    void vscode.window.showInformationMessage(t("Open a file to inspect its encoding."));
    return;
  }
  const snapshot = snapshotPlan(document.uri, comparison);
  const local = localTarget(document, comparison);
  const sides = comparison ? [comparison.original, comparison.modified] : [document.uri];
  if (!sides.some((uri) => isReopenableScheme(uri.scheme))) {
    if (snapshot || local) {
      const choices = [];
      if (snapshot) choices.push({ action: "snapshot", ...snapshotChoice(snapshot) });
      if (local) choices.push(localChoice());
      const choice = await vscode.window.showQuickPick(choices, { title: t("Agent Snapshot Encoding") });
      if (choice?.action === "localSnapshot" && local) await previewLocalSnapshot(local);
      if (choice?.action === "snapshot" && snapshot) await openSnapshot(snapshot);
      return;
    }
    void vscode.window.showInformationMessage(
      t("This view has no working file or Git version to reopen. Open the working file to set a folder encoding."),
    );
    return;
  }
  const { selected, match, resolutions, fileUri, iso2022JpConvertUri } =
    await pickInspectionAction(document, comparison, effectiveMultiDiffs, { snapshot, canPreviewLocalSnapshot: !!local });
  if (!selected) return;

  if (selected.action === "localSnapshot" && local) return previewLocalSnapshot(local);
  if (selected.action === "snapshot" && snapshot) return openSnapshot(snapshot);
  if (selected.action === "switchComparison" && comparison) {
    return switchComparison(comparison, effectiveMultiDiffs);
  }

  if (selected.action === "openWorkingFile") {
    const workingFileUri =
      comparison?.modified.scheme === "file"
        ? comparison.modified
        : comparison?.original.scheme === "file"
          ? comparison.original
          : undefined;
    if (workingFileUri && typeof vscode.window.showTextDocument === "function") {
      const targetDoc =
        findDocument(workingFileUri) ?? (await vscode.workspace.openTextDocument(workingFileUri));
      await vscode.window.showTextDocument(targetDoc, { preview: false, preserveFocus: false });
    }
    return;
  }

  if (selected.action === "convertRule" || selected.action === "convertFile") {
    const convertTargetUri =
      selected.action === "convertFile" ? (iso2022JpConvertUri ?? fileUri) : fileUri;
    await vscode.commands.executeCommand(
      "autoEncoding.convertFile",
      convertTargetUri,
      selected.encoding,
    );
    const active = findDocument(convertTargetUri);
    if (active && !active.isClosed) {
      clearEncodingDetectionCache(convertTargetUri);
      clearFileEncodingInspection(convertTargetUri);
      await inspectFileDocument(active);
    }
    return;
  }

  if (selected.action === "candidate") {
    const selectedEncoding = selected.encoding;
    if (!selectedEncoding) return;
    if (comparison) {
      const targets = candidateTargetsFor(comparison, resolutions, selectedEncoding);
      if (targets.length > 0) {
        await reopenComparisonManually(
          comparison,
          targets.map((uri) => ({ uri, encoding: selectedEncoding })),
          true,
          false,
        );
      }
    } else {
      const matchesRule = Boolean(match && sameEncoding(selectedEncoding, match.rule.encoding));
      await reopenWithEncoding(
        document,
        selectedEncoding,
        !matchesRule,
        matchesRule ? "rule" : undefined,
      );
    }
    return;
  }
  if (selected.action === "expected") {
    if (comparison) {
      await reopenComparisonToExpectation(comparison, match?.rule.encoding);
    } else {
      const target = resolutions[0]?.encoding;
      if (target) {
        const manualOverride = Boolean(
          match && target.toLowerCase() !== match.rule.encoding.toLowerCase(),
        );
        await reopenWithEncoding(
          document,
          target,
          manualOverride,
          manualOverride ? undefined : resolutions[0]?.basis,
        );
      }
    }
    return;
  }
  if (selected.action === "registerFile" || selected.action === "registerFolder") {
    return registerRule(selected.action, document, fileUri, { comparison, multiDiffs: effectiveMultiDiffs });
  }
  return chooseEncoding(selected.action, document, comparison);
}

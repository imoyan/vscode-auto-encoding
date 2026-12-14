import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { conversionSelectionBackupBytes } from "./conversionCore.js";
import { hashBytes } from "./conversionResources.js";
import { encodingInfo } from "./rules.js";
import { classifyLineEndings } from "./scanCore.js";
import {
  AUTO_SOURCE,
  type ConversionCandidate,
  type ConversionSelection,
  formatByteSize,
  formatLineEndingSummary,
  previewText,
  replacingBackupNotice,
} from "./conversionPrompts.js";

export interface ConversionLocation {
  readonly folderUri: vscode.Uri;
  readonly folderRealPath: string;
  readonly workspaceRootRealPath: string;
  readonly maxFileSize: number;
}

interface CandidateInput {
  readonly location: ConversionLocation;
  readonly scope: "folder" | "file" | "standalone";
  readonly fileUri: vscode.Uri;
  readonly writeUri: vscode.Uri;
  readonly original: Uint8Array;
  readonly originalIdentity: string;
  readonly sourceEncoding: string;
  readonly targetEncoding: string;
  readonly targetLineEnding?: "lf" | "crlf";
  readonly text: string;
  readonly needsConfirmation: boolean;
}

export function createCandidate(input: CandidateInput): ConversionCandidate {
  const { folderUri, folderRealPath, workspaceRootRealPath, maxFileSize } = input.location;
  const {
    fileUri,
    writeUri,
    original,
    originalIdentity,
    sourceEncoding,
    targetEncoding,
    targetLineEnding,
    needsConfirmation,
    scope,
  } = input;
  const review = scope === "folder" && needsConfirmation;
  const prefix = review ? `${t("Review required (uncertain encoding)")} · ` : "";
  const beforeEol = classifyLineEndings(original, sourceEncoding);
  const eolLabel = formatLineEndingSummary(beforeEol);
  const relativePath = path.relative(folderUri.fsPath, fileUri.fsPath).replaceAll(path.sep, "/");
  return {
    uri: fileUri,
    writeUri,
    relativePath,
    sourceEncoding,
    targetEncoding,
    originalHash: hashBytes(original),
    originalSize: original.byteLength,
    originalIdentity,
    maxSize: maxFileSize,
    conversionRootRealPath: folderRealPath,
    workspaceRootRealPath,
    ...(scope === "standalone" ? { standalone: true } : {}),
    needsConfirmation,
    label: relativePath,
    description: `${prefix}${encodingInfo(sourceEncoding).label} → ${encodingInfo(targetEncoding).label} / ${eolLabel} → ${targetLineEnding?.toUpperCase() ?? eolLabel}`,
    detail: previewText(input.text),
    picked: !review,
  };
}

export async function confirmSelection(
  state: vscode.Memento,
  scope: "file" | "folder",
  selection: ConversionSelection,
): Promise<ConversionSelection | undefined> {
  const { selected, sourceEncoding, targetEncoding, targetLineEnding } = selection;
  const backupBytes = conversionSelectionBackupBytes(
    selected.map((candidate) => candidate.originalSize),
  );
  if (backupBytes === undefined) {
    void vscode.window.showErrorMessage(
      t("Backup size for selected files exceeds 512 MiB. Please convert smaller batches."),
    );
    return undefined;
  }

  const needsConfirmationCount = selected.filter((candidate) => candidate.needsConfirmation).length;
  if (scope === "file" && needsConfirmationCount === 0) return selection;

  const eolPart = targetLineEnding
    ? t("EOL → {0}", targetLineEnding.toUpperCase())
    : t("Keep EOL");
  let conversionDescription: string;
  if (sourceEncoding === AUTO_SOURCE) {
    const target = targetEncoding === AUTO_SOURCE
      ? t("Auto-detect (keep encoding)")
      : t("Auto-detect → {0}", encodingInfo(targetEncoding).label);
    conversionDescription = `${target} / ${eolPart}`;
  } else {
    conversionDescription = `${encodingInfo(sourceEncoding).label} → ${encodingInfo(targetEncoding).label} / ${eolPart}`;
  }
  const backupNotice = replacingBackupNotice(state);
  const confirmAction = t("Convert");
  const confirm = await vscode.window.showWarningMessage(
    t("Convert {0} file(s)? {1}.", selected.length, conversionDescription) +
      (needsConfirmationCount > 0
        ? ` ${t("{0} file(s) have uncertain encoding detection.", needsConfirmationCount)}`
        : "") +
      ` ${t("Original data ({0}) will be backed up locally.", formatByteSize(backupBytes))}` +
      backupNotice,
    { modal: true },
    confirmAction,
  );
  return confirm === confirmAction ? selection : undefined;
}

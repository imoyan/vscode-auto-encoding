import * as vscode from "vscode";
import { t } from "./l10n.js";
import { type ConversionTargetWriteError, protectedConversionSession } from "./conversionCore.js";
import {
  LAST_BACKUP_KEY,
  PROTECTED_BACKUP_KEY,
  activeConversionState,
  isConversionBackupSession,
} from "./conversionBackup.js";
import { encodingInfo } from "./rules.js";
import { type ConversionSelection } from "./conversionSelection.js";

export interface ConversionCounts {
  converted: number;
  skippedChanged: number;
  skippedDirty: number;
  failed: number;
}

export interface RecoveryNotice {
  readonly path: string;
  readonly phase: ConversionTargetWriteError["phase"];
}

export interface ConversionCompletion {
  readonly message: string;
  readonly backupSession: string;
  readonly converted: boolean;
  readonly recovery: RecoveryNotice | undefined;
  readonly backupManagementFailed: boolean;
  readonly pointerRollbackFailed: boolean;
}

export interface ConversionRunResult {
  readonly counts: ConversionCounts;
  readonly backupSession: string;
  readonly recovery: RecoveryNotice | undefined;
  readonly backupManagementFailed: boolean;
  readonly pointerRollbackFailed: boolean;
}

type RestoreSession = (session: string) => Promise<boolean>;

export async function notifyProtectedConversion(
  context: vscode.ExtensionContext,
  restore: RestoreSession,
): Promise<void> {
  const state = activeConversionState(context);
  const stored = protectedConversionSession(
    state.get<unknown>(LAST_BACKUP_KEY),
    state.get<unknown>(PROTECTED_BACKUP_KEY),
  );
  if (!stored) {
    return;
  }
  let sessionUri: vscode.Uri;
  try {
    sessionUri = vscode.Uri.parse(stored);
  } catch {
    void vscode.window.showWarningMessage(
      t("The previous conversion may not have completed, and the backup location could not be verified."),
    );
    return;
  }
  if (!(await isConversionBackupSession(context.globalStorageUri, sessionUri))) {
    void vscode.window.showWarningMessage(
      t("The previous conversion may not have completed, and the backup location is invalid."),
    );
    return;
  }
  try {
    const stat = await vscode.workspace.fs.stat(sessionUri);
    if (stat.type !== vscode.FileType.Directory) {
      throw new Error("not a directory");
    }
  } catch {
    void vscode.window.showWarningMessage(
      t("The previous conversion may not have completed, and the backup at {0} could not be accessed.", sessionUri.fsPath),
    );
    return;
  }
  const action = t("Review Restore");
  const selected = await vscode.window.showWarningMessage(
    t("The previous conversion may not have completed. Backup: {0}", sessionUri.fsPath),
    action,
  );
  if (selected === action) {
    await restore(stored);
  }
}

export function notifyConversionResult(
  completion: ConversionCompletion,
  undoTarget: () => string | undefined,
  restore: RestoreSession,
): boolean {
  if (completion.pointerRollbackFailed) {
    const action = t("Undo");
    const expectedSession = undoTarget();
    const warning = expectedSession
      ? vscode.window.showWarningMessage(completion.message, action)
      : vscode.window.showWarningMessage(completion.message);
    void warning.then(
      (result) => {
        if (result === action && expectedSession) {
          void restore(expectedSession);
        }
      },
      () => undefined,
    );
    return false;
  }
  const action = completion.recovery ? t("Try Restoring from Backup") : t("Undo");
  const notification = completion.recovery
    ? vscode.window.showWarningMessage(completion.message, { modal: true }, action)
    : completion.backupManagementFailed
      ? vscode.window.showWarningMessage(completion.message, action)
      : vscode.window.showInformationMessage(completion.message, action);
  void notification.then(
    (result) => {
      if (result === action) {
        void restore(completion.backupSession);
      }
    },
    () => undefined,
  );
  return completion.converted;
}

export function describeConversion(
  conversion: ConversionRunResult,
  selection: ConversionSelection,
  previous: string | undefined,
): ConversionCompletion | undefined {
  const { targetEncoding, targetLineEnding } = selection;
  const counts = conversion.counts;
  if (
    counts.converted === 0 &&
    !conversion.recovery &&
    conversion.pointerRollbackFailed
  ) {
    return {
      message:
        t(
          "Conversion failed. Changed: {0}, Unsaved: {1}, Failed: {2}. Could not save backup metadata.",
          counts.skippedChanged,
          counts.skippedDirty,
          counts.failed,
        ) +
        (previous
          ? ` ${t("Undo will target the previous conversion. Previous backup is preserved at {0}.", vscode.Uri.parse(previous).fsPath)}`
          : ""),
      backupSession: conversion.backupSession,
      converted: false,
      recovery: undefined,
      backupManagementFailed: true,
      pointerRollbackFailed: true,
    };
  }
  if (counts.converted === 0 && !conversion.recovery) {
    void vscode.window.showWarningMessage(
      t(
        "Conversion failed. Changed: {0}, Unsaved: {1}, Failed: {2}.",
        counts.skippedChanged,
        counts.skippedDirty,
        counts.failed,
      ),
    );
    return undefined;
  }
  const written = counts.converted + (conversion.recovery?.phase === "metadata" ? 1 : 0);
  const convertedSummary =
    targetEncoding === "auto" && targetLineEnding
      ? t(
          "Converted line endings to {0} in {1} file(s).",
          targetLineEnding.toUpperCase(),
          written,
        )
      : targetLineEnding
        ? t(
            "Converted {0} file(s) to {1} ({2}).",
            written,
            encodingInfo(targetEncoding).label,
            targetLineEnding.toUpperCase(),
          )
        : t(
            "Converted {0} file(s) to {1}.",
            written,
            encodingInfo(targetEncoding).label,
          );
  let message = convertedSummary + skippedSummary(counts);
  if (conversion.backupManagementFailed) {
    message += ` ${t("Could not save backup metadata. Backup data is preserved; please verify restore target.")}`;
  }
  if (conversion.recovery) {
    const { path, phase } = conversion.recovery;
    const backup = vscode.Uri.parse(conversion.backupSession).fsPath;
    const warning = phase === "metadata"
      ? t(
          "{0} was written, but the backup metadata could not be finalized. Check the file before retrying. Backup: {1}",
          path,
          backup,
        )
      : t(
          "{0} failed both writing and immediate recovery. Backup data is preserved at {1}.",
          path,
          backup,
        );
    message = `${message}\n\n${warning}`;
  }
  return {
    message,
    backupSession: conversion.backupSession,
    converted: counts.converted > 0,
    recovery: conversion.recovery,
    backupManagementFailed: conversion.backupManagementFailed,
    pointerRollbackFailed: false,
  };
}

function skippedSummary(counts: ConversionCounts): string {
  const messages: string[] = [];
  if (counts.skippedChanged > 0) {
    messages.push(t("changed {0}", counts.skippedChanged));
  }
  if (counts.skippedDirty > 0) {
    messages.push(t("unsaved {0}", counts.skippedDirty));
  }
  if (counts.failed > 0) {
    messages.push(t("failed {0}", counts.failed));
  }
  return messages.length > 0 ? ` ${t("Skipped: {0}.", messages.join(", "))}` : "";
}

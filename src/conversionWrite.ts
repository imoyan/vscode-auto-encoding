import * as vscode from "vscode";
import { t } from "./l10n.js";
import {
  ConversionTargetWriteError,
  writeConversionIfCurrent,
} from "./conversionCore.js";
import {
  LAST_BACKUP_KEY,
  PROTECTED_BACKUP_KEY,
  type BackupRecord,
  writeJsonAtomic,
  deleteIfPresent,
} from "./conversionBackup.js";
import type { ConversionCandidate, ConversionSelection } from "./conversionSelection.js";
import { targetPathIsCurrent } from "./conversionTarget.js";
import {
  prepareConversion,
  isDirty,
  hashBytes,
  reopenCleanDocument,
} from "./conversionResources.js";
import { encodingInfo } from "./rules.js";
import { PinnedLocalFile } from "./pinnedLocalFile.js";
import type { ConversionCounts, RecoveryNotice } from "./conversionNotifications.js";

interface WriteSession {
  readonly state: vscode.Memento;
  readonly sessionUri: vscode.Uri;
  readonly registerBackup: () => Promise<void>;
}

async function writeWithBackup(
  session: WriteSession,
  candidate: ConversionCandidate,
  index: number,
  file: PinnedLocalFile,
  converted: Uint8Array,
): Promise<boolean> {
  const { state, sessionUri, registerBackup } = session;
  const original = file.read.bytes;
  const serial = String(index + 1).padStart(6, "0");
  const backupFile = `${serial}.bin`;
  const backupUri = vscode.Uri.joinPath(sessionUri, backupFile);
  const recordUri = vscode.Uri.joinPath(sessionUri, `${serial}.json`);
  const record: BackupRecord = {
    version: 1,
    originalUri: candidate.uri.toString(),
    resolvedUri: candidate.writeUri.toString(),
    conversionRootUri: vscode.Uri.file(candidate.conversionRootRealPath).toString(),
    ...(candidate.standalone
      ? { standalone: true }
      : {
          workspaceRootUri: vscode.Uri.file(candidate.workspaceRootRealPath).toString(),
        }),
    relativePath: candidate.relativePath,
    backupFile,
    originalHash: candidate.originalHash,
    convertedHash: hashBytes(converted),
    originalSize: original.byteLength,
    convertedSize: converted.byteLength,
    recoveryRequired: false,
    sourceEncoding: candidate.sourceEncoding,
    targetEncoding: candidate.targetEncoding,
  };
  return writeConversionIfCurrent({
    writeBackup: async () => vscode.workspace.fs.writeFile(backupUri, original),
    writeRecord: async () => writeJsonAtomic(recordUri, record),
    isCurrent: async () =>
      (await targetPathIsCurrent(candidate)) &&
      !isDirty(candidate.uri, candidate.writeUri) &&
      (await file.isCurrent()),
    registerBackup,
    markTargetStarted: async () => {
      await state.update(PROTECTED_BACKUP_KEY, sessionUri.toString());
      await writeJsonAtomic(recordUri, { ...record, recoveryRequired: true });
    },
    writeTarget: async () => file.writeConverted(converted),
    recoverTarget: async () => {
      throw new Error("Retaining backup because immediate recovery cannot be guaranteed safely.");
    },
    markTargetCompleted: async () => {
      await writeJsonAtomic(recordUri, record);
      if (state.get<string>(PROTECTED_BACKUP_KEY) === sessionUri.toString()) {
        await state.update(PROTECTED_BACKUP_KEY, undefined);
      }
    },
    cleanupBackup: async () => {
      await deleteIfPresent(recordUri);
      await deleteIfPresent(backupUri);
    },
  });
}

async function writeCandidate(
  session: WriteSession,
  candidate: ConversionCandidate,
  index: number,
  targetLineEnding: "lf" | "crlf" | undefined,
  onFileTouched: (uri: vscode.Uri) => void,
): Promise<keyof ConversionCounts | RecoveryNotice> {
  if (isDirty(candidate.uri, candidate.writeUri)) return "skippedDirty";
  let file: PinnedLocalFile | undefined;
  try {
    if (!(await targetPathIsCurrent(candidate))) {
      return "skippedChanged";
    }
    file = await PinnedLocalFile.open(
      candidate.workspaceRootRealPath,
      candidate.writeUri.fsPath,
      candidate.maxSize,
      true,
    );
    const read = file?.read;
    if (
      !file ||
      !read ||
      read.identity !== candidate.originalIdentity ||
      isDirty(candidate.uri, candidate.writeUri) ||
      read.contentHash !== candidate.originalHash
    ) {
      return "skippedChanged";
    }
    const original = read.bytes;
    const prepared = await prepareConversion(
      original,
      candidate.sourceEncoding,
      candidate.targetEncoding,
      undefined,
      targetLineEnding,
    );
    if (!prepared) {
      return "skippedChanged";
    }
    if (isDirty(candidate.uri, candidate.writeUri) || !(await file.isCurrent())) {
      return "skippedChanged";
    }
    if (!(await writeWithBackup(session, candidate, index, file, prepared.converted))) {
      return "skippedChanged";
    }
    onFileTouched(candidate.uri);
    await reopenCleanDocument(candidate.uri, candidate.targetEncoding);
    return "converted";
  } catch (error) {
    return error instanceof ConversionTargetWriteError && error.recoveryFailed
      ? { path: candidate.relativePath, phase: error.phase }
      : "failed";
  } finally {
    await file?.dispose();
  }
}

export async function writeConversionBatch(
  state: vscode.Memento,
  sessionUri: vscode.Uri,
  selection: ConversionSelection,
  onFileTouched: (uri: vscode.Uri) => void,
) {
  const { selected: candidates, targetEncoding, targetLineEnding } = selection;
  let backupRegistered = false;
  const session: WriteSession = {
    state,
    sessionUri,
    registerBackup: async () => {
      if (backupRegistered) return;
      await state.update(LAST_BACKUP_KEY, sessionUri.toString());
      backupRegistered = true;
    },
  };
  let recovery: RecoveryNotice | undefined;
  const progressTitle =
    targetEncoding === "auto"
      ? t("Converting line endings ({0})", targetLineEnding?.toUpperCase() ?? "")
      : t("Converting to {0}", encodingInfo(targetEncoding).label);
  const counts = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: progressTitle,
      cancellable: false,
    },
    async (progress) => {
      const counts: ConversionCounts = {
        converted: 0,
        skippedChanged: 0,
        skippedDirty: 0,
        failed: 0,
      };
      for (const [index, candidate] of candidates.entries()) {
        progress.report({
          increment: 100 / candidates.length,
          message: `${index + 1}/${candidates.length} ${candidate.relativePath}`,
        });
        const result = await writeCandidate(session, candidate, index, targetLineEnding, onFileTouched);
        if (typeof result !== "string") {
          recovery = result;
          if (result.phase === "write") counts.failed++;
          break;
        }
        counts[result]++;
      }
      return counts;
    },
  );
  return { counts, recovery, backupRegistered };
}

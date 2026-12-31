import * as vscode from "vscode";
import { t } from "./l10n.js";
import { conversionBackupReadLimit } from "./conversionCore.js";
import {
  LAST_BACKUP_KEY,
  PROTECTED_BACKUP_KEY,
  type BackupRecord,
  activeConversionState,
  isConversionBackupSession,
  readBackupRecord,
  readBackupResource,
  deleteStoredBackupSession,
  writeJsonAtomic,
} from "./conversionBackup.js";
import { isDirty, hashBytes, reopenCleanDocument } from "./conversionResources.js";
import { PinnedLocalFile, readPinnedLocalFile } from "./pinnedLocalFile.js";
import { type ConversionTarget, targetPathIsCurrent } from "./conversionTarget.js";
import {
  resolveRealDirectory,
  resolveRealPathWithin,
  resolveStandaloneRegularFile,
} from "./localPathSafety.js";

interface ResolvedRecoveryTarget {
  readonly rootRealPath?: string;
  readonly conversionRootRealPath?: string;
  readonly resolvedUri?: vscode.Uri;
  readonly standalone: boolean;
  readonly manualRecoveryRequired: boolean;
}

interface RecoverySession {
  readonly sessionString: string;
  readonly sessionUri: vscode.Uri;
  readonly protectedKey: string;
  readonly state: vscode.Memento;
  readonly onFileTouched: (uri: vscode.Uri) => void;
}

type RecoveryOutcome = "restored" | "alreadyRestored" | "skipped" | "failed" | "manual";

async function confirmInterruptedWrite(record: BackupRecord): Promise<boolean> {
  if (!record.recoveryRequired) return false;
  const restoreAction = t("Restore from Backup");
  const recovery = await vscode.window.showWarningMessage(
    t(
      "{0} may not have finished writing during the previous conversion or restore. Replace the current contents with the backed-up original data?",
      record.relativePath,
    ),
    { modal: true },
    restoreAction,
  );
  return recovery === restoreAction;
}

interface RecoveryPlan {
  readonly record: BackupRecord;
  readonly recordUri: vscode.Uri;
  readonly backupBytes: Uint8Array;
  readonly rootRealPath: string;
  readonly maxSize: number;
  readonly identity: string;
  readonly contentHash: string;
  readonly target: ConversionTarget;
}

async function markRestored(recordUri: vscode.Uri, record: BackupRecord): Promise<void> {
  await writeJsonAtomic(recordUri, { ...record, recoveryRequired: false, restored: true });
}

async function prepareRecovery(
  sessionUri: vscode.Uri,
  recordUri: vscode.Uri,
  backupFile: string,
): Promise<RecoveryPlan | Exclude<RecoveryOutcome, "restored">> {
  const record = await readBackupRecord(recordUri);
  if (!record || record.backupFile !== backupFile) return "failed";
  if (record.restored) return "alreadyRestored";
  const originalUri = vscode.Uri.parse(record.originalUri);
  if (originalUri.scheme !== "file") {
    return "skipped";
  }
  const target = await resolveRecoveryTarget(record, originalUri);
  const { rootRealPath, conversionRootRealPath, resolvedUri } = target;
  if (target.manualRecoveryRequired) {
    return "manual";
  }
  if (
    !rootRealPath ||
    !conversionRootRealPath ||
    !resolvedUri ||
    record.resolvedUri !== resolvedUri.toString() ||
    isDirty(originalUri, resolvedUri)
  ) {
    return "skipped";
  }
  const maxSize = conversionBackupReadLimit(record.originalSize, record.convertedSize);
  const current = await readPinnedLocalFile(
    rootRealPath,
    resolvedUri.fsPath,
    maxSize,
  );
  if (!current || isDirty(originalUri, resolvedUri)) {
    return "skipped";
  }
  const currentHash = current.contentHash;
  if (currentHash === record.originalHash) {
    await markRestored(recordUri, record);
    return "alreadyRestored";
  }
  if (currentHash !== record.convertedHash && !(await confirmInterruptedWrite(record))) {
    return "skipped";
  }
  const backupBytes = await readVerifiedBackup(sessionUri, record);
  if (!backupBytes) return "failed";
  return {
    record,
    recordUri,
    backupBytes,
    rootRealPath,
    maxSize,
    identity: current.identity,
    contentHash: currentHash,
    target: {
      uri: originalUri,
      writeUri: resolvedUri,
      conversionRootRealPath,
      standalone: target.standalone,
    },
  };
}

async function writeProtectedRestore(
  session: RecoverySession,
  plan: RecoveryPlan,
  file: PinnedLocalFile,
): Promise<boolean> {
  const { state, protectedKey, sessionString } = session;
  const { target, recordUri, record, backupBytes } = plan;
  const { uri, writeUri } = target;
  const previousProtection = state.get<string>(protectedKey);
  let writeMayHaveStarted = false;
  try {
    await state.update(protectedKey, sessionString);
    await writeJsonAtomic(recordUri, { ...record, recoveryRequired: true });
    if (
      isDirty(uri, writeUri) ||
      !(await targetPathIsCurrent(target)) ||
      !(await file.isCurrent()) ||
      isDirty(uri, writeUri)
    ) {
      return false;
    }
    writeMayHaveStarted = true;
    if (!(await file.writeConverted(backupBytes))) {
      writeMayHaveStarted = false;
      return false;
    }
    return true;
  } finally {
    if (!writeMayHaveStarted) {
      await writeJsonAtomic(recordUri, record);
      await state.update(protectedKey, previousProtection);
    }
  }
}

async function restoreRecord(session: RecoverySession, serial: string): Promise<RecoveryOutcome> {
  let file: PinnedLocalFile | undefined;
  try {
    const recordUri = vscode.Uri.joinPath(session.sessionUri, `${serial}.json`);
    const plan = await prepareRecovery(session.sessionUri, recordUri, `${serial}.bin`);
    if (typeof plan === "string") return plan;
    const { target, rootRealPath, maxSize, record } = plan;
    const { uri: originalUri, writeUri: resolvedUri } = target;
    file = await PinnedLocalFile.open(
      rootRealPath,
      resolvedUri.fsPath,
      maxSize,
      true,
    );
    if (
      !file ||
      file.read.identity !== plan.identity ||
      file.read.contentHash !== plan.contentHash ||
      isDirty(originalUri, resolvedUri)
    ) {
      return "skipped";
    }
    if (!(await writeProtectedRestore(session, plan, file))) return "skipped";
    await markRestored(recordUri, record);
    session.onFileTouched(originalUri);
    await reopenCleanDocument(originalUri, record.sourceEncoding);
    return "restored";
  } catch {
    return "failed";
  } finally {
    await file?.dispose();
  }
}

async function inspectBackupPairs(sessionUri: vscode.Uri) {
  const entries = await vscode.workspace.fs.readDirectory(sessionUri);
  const files = new Set(
    entries.filter(([, type]) => type === vscode.FileType.File).map(([name]) => name),
  );
  const pairs: string[] = [];
  for (const name of files) {
    const serial = /^(\d+)\.json$/.exec(name)?.[1];
    if (serial && files.has(`${serial}.bin`)) pairs.push(serial);
  }
  const incomplete = !pairs.length || pairs.length * 2 !== entries.length;
  return { pairs: pairs.sort(), incomplete };
}

export async function restoreLastConversion(
  context: vscode.ExtensionContext,
  onFilesChanged: () => void,
  stored?: string | null,
  onFileTouched: (uri: vscode.Uri) => void = () => undefined,
  backup = { lastKey: LAST_BACKUP_KEY, protectedKey: PROTECTED_BACKUP_KEY, protectSkipped: true },
  state: vscode.Memento = activeConversionState(context),
): Promise<boolean> {
  const { lastKey, protectedKey } = backup;
  const sessionString = stored === undefined ? state.get<string>(lastKey) : stored;
  if (!sessionString) {
    void vscode.window.showInformationMessage(t("No previous conversion to undo in this workspace."));
    return false;
  }
  const sessionUri = vscode.Uri.parse(sessionString);
  if (!(await isConversionBackupSession(context.globalStorageUri, sessionUri))) {
    void vscode.window.showErrorMessage(t("Invalid conversion backup location."));
    return false;
  }
  const undoAction = t("Undo");
  const confirm = await vscode.window.showWarningMessage(
    t("Undo the last conversion. Files modified after conversion will be skipped and not overwritten."),
    { modal: true },
    undoAction,
  );
  if (confirm !== undoAction) {
    return false;
  }

  const session = { sessionString, sessionUri, protectedKey, state, onFileTouched };
  const counts = { restored: 0, alreadyRestored: 0, skipped: 0, failed: 0, manual: 0 };
  let inventoryProblem: boolean;
  try {
    const inventory = await inspectBackupPairs(sessionUri);
    inventoryProblem = inventory.incomplete;
    for (const serial of inventory.pairs) {
      const result = await restoreRecord(session, serial);
      counts[result]++;
    }
    if (!inventoryProblem && counts.restored + counts.alreadyRestored === inventory.pairs.length) {
      const latest = await inspectBackupPairs(sessionUri);
      inventoryProblem =
        latest.incomplete ||
        latest.pairs.length !== inventory.pairs.length ||
        latest.pairs.some((serial, index) => serial !== inventory.pairs[index]);
    }
  } catch (error) {
    inventoryProblem = true;
    const message = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(t("Failed to read conversion backup: {0}", message));
  }

  const { restored, alreadyRestored, skipped, manual } = counts;
  const failed = counts.failed + manual;
  if (!inventoryProblem && skipped === 0 && failed === 0) {
    await state.update(lastKey, undefined);
    if (state.get<string>(protectedKey) === sessionString) {
      await state.update(protectedKey, undefined);
    }
    await deleteStoredBackupSession(context.globalStorageUri, sessionUri.toString());
  } else if (backup.protectSkipped) {
    await state.update(protectedKey, sessionString);
  }
  if (inventoryProblem || failed > 0) {
    void vscode.window.showErrorMessage(
      t(
        "Some files could not be automatically restored safely. Backup data is preserved at {0}.",
        sessionUri.fsPath,
      ),
    );
  }
  const summaryParts = [t("Restored {0} file(s).", restored)];
  if (alreadyRestored > 0) summaryParts.push(t("Already restored: {0}.", alreadyRestored));
  if (skipped > 0) summaryParts.push(t("Skipped (modified or unsaved): {0}.", skipped));
  if (failed > 0) summaryParts.push(t("Failed: {0}.", failed));
  void vscode.window.showInformationMessage(summaryParts.join(" "));
  if (restored > 0) {
    onFilesChanged();
  }
  return restored > 0;
}

async function resolveRecoveryTarget(
  record: BackupRecord,
  originalUri: vscode.Uri,
): Promise<ResolvedRecoveryTarget> {
  const storedConversionRoot = vscode.Uri.parse(record.conversionRootUri);
  if (record.standalone) {
    const conversionRootRealPath =
      storedConversionRoot.scheme === "file"
        ? await resolveRealDirectory(storedConversionRoot.fsPath)
        : undefined;
    if (!conversionRootRealPath) {
      return { standalone: true, manualRecoveryRequired: false };
    }
    const standaloneFile = await resolveStandaloneRegularFile(originalUri.fsPath);
    if (!standaloneFile || standaloneFile.parentRealPath !== conversionRootRealPath) {
      return {
        rootRealPath: conversionRootRealPath,
        conversionRootRealPath,
        standalone: true,
        manualRecoveryRequired: true,
      };
    }
    return {
      rootRealPath: conversionRootRealPath,
      conversionRootRealPath,
      resolvedUri: vscode.Uri.file(standaloneFile.fileRealPath),
      standalone: true,
      manualRecoveryRequired: false,
    };
  }

  const workspaceRootRealPath = await resolveOpenWorkspaceRoot(record);
  const conversionRootRealPath =
    workspaceRootRealPath && storedConversionRoot.scheme === "file"
      ? await resolveRealPathWithin(workspaceRootRealPath, storedConversionRoot.fsPath)
      : undefined;
  const resolvedPath = conversionRootRealPath
    ? await resolveRealPathWithin(conversionRootRealPath, originalUri.fsPath)
    : undefined;
  const resolvedUri = resolvedPath ? vscode.Uri.file(resolvedPath) : undefined;
  return {
    rootRealPath: workspaceRootRealPath,
    conversionRootRealPath,
    resolvedUri,
    standalone: false,
    manualRecoveryRequired: Boolean(
      workspaceRootRealPath && conversionRootRealPath && !resolvedUri,
    ),
  };
}

async function resolveOpenWorkspaceRoot(record: BackupRecord): Promise<string | undefined> {
  if (!record.workspaceRootUri) {
    return undefined;
  }
  const storedRoot = vscode.Uri.parse(record.workspaceRootUri);
  if (storedRoot.scheme !== "file") {
    return undefined;
  }
  const storedRealPath = await resolveRealDirectory(storedRoot.fsPath);
  if (!storedRealPath) {
    return undefined;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (
      folder.uri.scheme === "file" &&
      (await resolveRealDirectory(folder.uri.fsPath)) === storedRealPath
    ) {
      return storedRealPath;
    }
  }
  return undefined;
}

async function readVerifiedBackup(
  sessionUri: vscode.Uri,
  record: BackupRecord,
): Promise<Uint8Array | undefined> {
  const backup = await readBackupResource(
    vscode.Uri.joinPath(sessionUri, record.backupFile),
    record.originalSize,
  );
  return backup && hashBytes(backup.bytes) === record.originalHash
    ? backup.bytes
    : undefined;
}

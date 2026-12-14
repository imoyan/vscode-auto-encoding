import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ConversionOperationGate, conversionBackupDisposition } from "./conversionCore.js";
import { writeConversionBatch } from "./conversionWrite.js";
import {
  LAST_BACKUP_KEY,
  PROTECTED_BACKUP_KEY,
  activeConversionState,
  isConversionBackupSession,
  pruneEmptyWindowBackups,
  deleteStoredBackupSession,
} from "./conversionBackup.js";
import { selectConversion, type ConversionSelection } from "./conversionSelection.js";
import { restoreLastConversion } from "./conversionRecovery.js";
import {
  type ConversionRunResult,
  type ConversionCompletion,
  describeConversion,
  notifyConversionResult,
  notifyProtectedConversion,
} from "./conversionNotifications.js";

interface PointerRollback {
  readonly state: vscode.Memento;
  readonly failedSession: string;
  readonly previousSession: string | undefined;
  readonly protectedPreviousSession: string | undefined;
}

export class ConversionManager {
  private readonly operationGate = new ConversionOperationGate();
  private pendingPointerRollback: PointerRollback | undefined;

  public constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly expectedEncodingFor: (uri: vscode.Uri) => string | undefined,
    private readonly configurationFor: (
      scope: vscode.ConfigurationScope,
    ) => vscode.WorkspaceConfiguration,
    private readonly onFilesChanged: () => void = () => undefined,
    private readonly onFileTouched: (uri: vscode.Uri) => void = () => undefined,
  ) {}

  public async notifyProtectedConversion(): Promise<void> {
    await notifyProtectedConversion(this.context, (session) => this.undoBackupSession(session));
  }

  public async convertFolder(
    suppliedUri?: vscode.Uri,
    suppliedTargetEncoding?: string,
  ): Promise<boolean> {
    return this.convert(suppliedUri, suppliedTargetEncoding, "folder");
  }

  public async convertFile(
    uri?: vscode.Uri,
    suppliedTargetEncoding?: string,
  ): Promise<boolean> {
    return this.convert(uri, suppliedTargetEncoding, "file");
  }

  private async convert(
    suppliedUri: vscode.Uri | undefined,
    suppliedTargetEncoding: string | undefined,
    scope: "folder" | "file",
  ): Promise<boolean> {
    const completion = await this.runExclusive(
      () => this.convertExclusive(suppliedUri, suppliedTargetEncoding, scope),
    );
    if (!completion) {
      return false;
    }
    return notifyConversionResult(
      completion,
      () => this.undoTarget(),
      (session) => this.undoBackupSession(session),
    );
  }

  private async convertExclusive(
    suppliedUri: vscode.Uri | undefined,
    suppliedTargetEncoding: string | undefined,
    scope: "folder" | "file",
  ): Promise<ConversionCompletion | undefined> {
    const selection = await selectConversion({
      context: this.context,
      expectedEncodingFor: (uri) => this.expectedEncodingFor(uri),
      configurationFor: (scope) => this.configurationFor(scope),
      suppliedUri,
      suppliedTargetEncoding,
      scope,
    });
    if (!selection) return undefined;
    const conversion = await this.performConversion(selection);
    if (conversion.counts.converted > 0 || conversion.recoveryRequiredPaths.length > 0) {
      this.onFilesChanged();
    }
    return describeConversion(conversion, selection, this.pendingPointerRollback?.previousSession);
  }

  public async undoLastConversion(): Promise<boolean> {
    return this.undoBackupSession();
  }

  private async undoBackupSession(expectedSession?: string): Promise<boolean> {
    return (
      (await this.runExclusive(async () => {
        await this.repairPendingPointerRollback();
        const state = activeConversionState(this.context);
        const session = this.undoTarget(state);
        if (expectedSession !== undefined && session !== expectedSession) {
          void vscode.window.showInformationMessage(
            t("Another conversion occurred after this notification, so the older conversion was not undone."),
          );
          return false;
        }
        return restoreLastConversion(
          this.context,
          () => this.onFilesChanged(),
          session ?? null,
          (uri) => this.onFileTouched(uri),
          undefined,
          state,
        );
      })) ?? false
    );
  }

  private undoTarget(
    state: vscode.Memento = activeConversionState(this.context),
  ): string | undefined {
    const last = state.get<string>(LAST_BACKUP_KEY);
    const pending = this.pendingPointerRollback;
    return pending && pending.state === state && last === pending.failedSession
      ? pending.previousSession
      : last;
  }

  private async repairPendingPointerRollback(): Promise<void> {
    if (this.pendingPointerRollback) {
      await this.rollbackPointers(this.pendingPointerRollback);
    }
  }

  private async rollbackPointers(rollback: PointerRollback): Promise<boolean> {
    const { state } = rollback;
    let saved = true;
    if (state.get<string>(LAST_BACKUP_KEY) === rollback.failedSession) {
      try {
        await state.update(LAST_BACKUP_KEY, rollback.previousSession);
      } catch {
        saved = false;
      }
    }
    const last = state.get<string>(LAST_BACKUP_KEY);
    const protectedTarget =
      last === rollback.failedSession || last === rollback.previousSession
        ? rollback.protectedPreviousSession
        : undefined;
    const protectedNow = state.get<string>(PROTECTED_BACKUP_KEY);
    if (
      (protectedNow === rollback.failedSession || protectedNow === undefined) &&
      protectedNow !== protectedTarget
    ) {
      try {
        await state.update(PROTECTED_BACKUP_KEY, protectedTarget);
      } catch {
        saved = false;
      }
    }
    const referenced =
      state.get<string>(LAST_BACKUP_KEY) === rollback.failedSession ||
      state.get<string>(PROTECTED_BACKUP_KEY) === rollback.failedSession;
    this.pendingPointerRollback = saved && !referenced ? undefined : rollback;
    if (!referenced) {
      try {
        await deleteStoredBackupSession(this.context.globalStorageUri, rollback.failedSession);
      } catch {
      }
    }
    return saved && !referenced;
  }

  private async performConversion(
    selection: ConversionSelection,
  ): Promise<ConversionRunResult> {
    await this.repairPendingPointerRollback();
    const state = activeConversionState(this.context);
    const stuck =
      this.pendingPointerRollback &&
      this.pendingPointerRollback.state === state &&
      state.get<string>(LAST_BACKUP_KEY) === this.pendingPointerRollback.failedSession
        ? this.pendingPointerRollback
        : undefined;
    const previousSession = stuck
      ? stuck.previousSession
      : state.get<string>(LAST_BACKUP_KEY);
    const protectedPreviousSession = stuck
      ? stuck.protectedPreviousSession
      : state.get<string>(PROTECTED_BACKUP_KEY);
    const timestamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const sessionUri = vscode.Uri.joinPath(
      this.context.globalStorageUri,
      "conversion-backups",
      `${timestamp}-${randomUUID()}`,
    );
    await vscode.workspace.fs.createDirectory(sessionUri);
    if (!(await isConversionBackupSession(this.context.globalStorageUri, sessionUri))) {
      throw new Error(t("Could not safely verify the backup location. Conversion was not started."));
    }
    const { counts, recoveryRequiredPaths, backupRegistered } = await writeConversionBatch(
      state,
      sessionUri,
      selection,
      (uri) => this.onFileTouched(uri),
    );
    const recoveryRequired = recoveryRequiredPaths.length > 0;
    let backupManagementFailed = false;
    let pointerRollbackFailed = false;
    try {
      const disposition = conversionBackupDisposition(
        counts.converted,
        recoveryRequired,
        backupRegistered,
      );
      if (disposition === "keepNewAndDeletePrevious") {
        if (previousSession !== protectedPreviousSession) {
          await deleteStoredBackupSession(this.context.globalStorageUri, previousSession);
        }
        await pruneEmptyWindowBackups(this.context);
      } else if (disposition === "restorePreviousAndDeleteNew") {
        pointerRollbackFailed = !(await this.rollbackPointers({
          state,
          failedSession: sessionUri.toString(),
          previousSession,
          protectedPreviousSession,
        }));
      } else if (disposition === "deleteUnusedNew") {
        await deleteStoredBackupSession(this.context.globalStorageUri, sessionUri.toString());
      }
      if (recoveryRequired) {
        await state.update(PROTECTED_BACKUP_KEY, sessionUri.toString());
      } else if (counts.converted > 0 && protectedPreviousSession === previousSession) {
        await state.update(PROTECTED_BACKUP_KEY, undefined);
      }
    } catch {
      backupManagementFailed = true;
    }
    return {
      counts,
      backupSession: sessionUri.toString(),
      recoveryRequiredPaths,
      backupManagementFailed,
      pointerRollbackFailed,
    };
  }

  public async runExclusive<T>(operation: () => Promise<T>): Promise<T | undefined> {
    const release = this.operationGate.enter();
    if (!release) {
      void vscode.window.showInformationMessage(
        t("An encoding conversion or restore is already in progress. Please wait until it finishes."),
      );
      return undefined;
    }
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

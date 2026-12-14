import * as vscode from "vscode";
import { t } from "./l10n.js";
import { clearWorkspaceRuleCache, notifyConfigurationLimit } from "./workspaceRules.js";
import {
  activeComparisonDocument,
  activeComparisonDocuments,
  alignActiveComparison,
  clearAutoReopenFailure,
  clearCleanFileEncodingInspections,
  clearEncodingDetectionCache,
  clearFileEncodingInspection,
  diagnosticFor,
  disposeClosedDocumentState,
  forgetManualEncoding,
  isInActiveComparison,
  isOpeningDocument,
  updateStatus,
  waitForOpeningDocument,
} from "./editorEncoding.js";
import { findDocument, isVisibleDocument } from "./editorEncodingState.js";
import { DocumentEncodingChecks } from "./documentEncodingChecks.js";

interface QueuedCheck {
  readonly document: vscode.TextDocument;
  readonly allowOpenWarning: boolean;
}

/** Coordinates per-document encoding checks, auto-reopen, diagnostics, and status bar updates. */
export class DocumentCoordinator {
  public readonly diagnostics: vscode.DiagnosticCollection;
  public readonly status: vscode.StatusBarItem;
  private readonly diagnosticUris = new Set<string>();
  private readonly pendingOperationUris = new Map<string, vscode.Uri>();
  private readonly checks = new DocumentEncodingChecks({
    updateDocumentState: (document) => this.updateDocumentState(document),
    clearDocumentDiagnostic: (uri) => this.clearDocumentDiagnostic(uri),
    refreshAfterComparisonAlignment: (document) => this.refreshAfterComparisonAlignment(document),
    cleanupClosedDocument: (uri) => this.cleanupClosedDocument(uri),
    recheck: (document) => this.ensureExpectedEncoding(document, { forceQueue: true }),
  });
  private readonly activeDocumentChecks = new Map<string, Promise<void>>();
  private readonly pendingDocumentChecks = new Map<string, QueuedCheck>();

  public constructor() {
    this.diagnostics = vscode.languages.createDiagnosticCollection("autoEncoding");
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
    this.status.command = "autoEncoding.inspectActiveFile";
  }

  public registerOperationTarget(uri: vscode.Uri): void {
    forgetManualEncoding(uri);
    this.checks.forgetWarning(uri.toString());
    this.pendingOperationUris.set(uri.toString(), uri);
  }

  public refreshOperationDocuments(): void {
    const targets = [...this.pendingOperationUris.values()];
    this.pendingOperationUris.clear();
    for (const uri of targets) {
      this.refreshOpenDocumentState(uri);
    }
  }

  public markFilesChanged(
    uri: vscode.Uri,
    options: { deleted?: boolean; recheckOpenDocument?: boolean } = {},
  ): void {
    clearEncodingDetectionCache(uri);
    clearAutoReopenFailure(uri);
    const openDoc = findDocument(uri);
    if (!openDoc?.isDirty) {
      clearFileEncodingInspection(uri);
      if (options.deleted) {
        this.checks.forgetWarning(uri.toString());
      }
    }
    if (
      options.recheckOpenDocument !== false &&
      openDoc &&
      !openDoc.isDirty &&
      (isVisibleDocument(openDoc) || this.hasDiagnostic(openDoc.uri))
    ) {
      void this.ensureExpectedEncoding(openDoc, { forceQueue: true });
    }
  }

  public updateDocumentState(document: vscode.TextDocument): void {
    if (document.isClosed) {
      this.clearDocumentDiagnostic(document.uri);
      return;
    }
    if (isVisibleDocument(document) || this.hasDiagnostic(document.uri)) {
      const diagnostic = diagnosticFor(document);
      this.setDocumentDiagnostic(document.uri, diagnostic);
    }
    const activeStatusDoc = vscode.window.activeTextEditor?.document ?? activeComparisonDocument();
    if (activeStatusDoc?.uri.toString() === document.uri.toString()) {
      updateStatus(this.status, document);
    } else if (activeStatusDoc && !activeStatusDoc.isClosed && isInActiveComparison(document)) {
      updateStatus(this.status, activeStatusDoc);
    }
  }

  public refreshAfterComparisonAlignment(sourceDocument?: vscode.TextDocument): void {
    const refreshed = new Set<string>();
    const refreshDoc = (doc: vscode.TextDocument | undefined): void => {
      if (!doc) return;
      const key = doc.uri.toString();
      if (refreshed.has(key)) return;
      refreshed.add(key);
      this.updateDocumentState(doc);
    };
    if (sourceDocument) {
      refreshDoc(findDocument(sourceDocument.uri) ?? sourceDocument);
    }
    for (const sideDoc of activeComparisonDocuments()) {
      refreshDoc(sideDoc);
    }
    const active = vscode.window.activeTextEditor?.document ?? activeComparisonDocument();
    if (active && !active.isClosed) {
      refreshDoc(active);
    } else if (!sourceDocument && !vscode.window.activeTextEditor) {
      this.status.hide();
    }
  }

  public async alignThenRefreshStatus(): Promise<void> {
    try {
      await alignActiveComparison();
      this.refreshAfterComparisonAlignment();
    } catch (error) {
      if (!notifyConfigurationLimit(error)) throw error;
    }
  }

  public async ensureExpectedEncoding(
    document: vscode.TextDocument,
    options?: { forceQueue?: boolean; allowOpenWarning?: boolean },
  ): Promise<void> {
    try {
      await this.runSerializedDocumentCheck(
        document,
        options,
      );
    } catch (error) {
      if (!notifyConfigurationLimit(error)) throw error;
      this.clearDocumentDiagnostic(document.uri);
      if (vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString()) {
        this.status.text = t("Check Encoding Rules");
        this.status.show();
      }
    }
  }

  public handleActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    try {
      if (editor) {
        this.updateDocumentState(editor.document);
        void this.ensureExpectedEncoding(editor.document);
      } else {
        const comparisonDoc = activeComparisonDocument();
        if (comparisonDoc && !comparisonDoc.isClosed) {
          updateStatus(this.status, comparisonDoc);
        } else {
          this.status.hide();
        }
      }
    } catch (error) {
      if (!notifyConfigurationLimit(error)) throw error;
    }
  }

  public handleDocumentClosed(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    this.clearDocumentDiagnostic(document.uri);
    if (isOpeningDocument(document.uri)) {
      void waitForOpeningDocument(document.uri).then(() => {
        if (this.checks.isReopening(key) || isOpeningDocument(document.uri)) return;
        const openAfter = findDocument(document.uri);
        if (!openAfter || openAfter.isClosed) {
          this.cleanupClosedDocument(document.uri);
        }
      });
    } else if (!this.checks.isReopening(key)) {
      this.cleanupClosedDocument(document.uri);
    }
    try {
      const active = vscode.window.activeTextEditor?.document ?? activeComparisonDocument();
      if (!active || active.isClosed) {
        this.status.backgroundColor = undefined;
        this.status.hide();
      }
    } catch (error) {
      if (!notifyConfigurationLimit(error)) throw error;
    }
  }

  public handleDocumentSaved(document: vscode.TextDocument): void {
    clearFileEncodingInspection(document.uri);
    clearAutoReopenFailure(document.uri);
    this.markFilesChanged(document.uri, { recheckOpenDocument: false });
    if (isVisibleDocument(document) || this.hasDiagnostic(document.uri)) {
      void this.ensureExpectedEncoding(document, { forceQueue: true });
    }
  }

  public resetForEnvironmentChange(refreshActiveStatus: boolean): void {
    clearWorkspaceRuleCache();
    clearEncodingDetectionCache();
    clearCleanFileEncodingInspections();
    clearAutoReopenFailure();
    this.checks.clearWarnings();
    if (refreshActiveStatus) {
      const active = vscode.window.activeTextEditor?.document ?? activeComparisonDocument();
      if (active && !active.isClosed) {
        try {
          this.updateDocumentState(active);
        } catch (error) {
          if (!notifyConfigurationLimit(error)) throw error;
        }
      }
    }
    (vscode.workspace.textDocuments ?? []).forEach(
      (document) => void this.ensureExpectedEncoding(document, { forceQueue: true }),
    );
  }

  private hasDiagnostic(uri: vscode.Uri): boolean {
    return typeof this.diagnostics.has === "function"
      ? this.diagnostics.has(uri)
      : this.diagnosticUris.has(uri.toString());
  }

  private setDocumentDiagnostic(uri: vscode.Uri, diagnostic: vscode.Diagnostic | undefined): void {
    const key = uri.toString();
    if (diagnostic) {
      this.diagnosticUris.add(key);
      this.diagnostics.set(uri, [diagnostic]);
    } else {
      this.diagnosticUris.delete(key);
      this.diagnostics.delete(uri);
    }
  }

  private clearDocumentDiagnostic(uri: vscode.Uri): void {
    this.diagnosticUris.delete(uri.toString());
    this.diagnostics.delete(uri);
  }

  private cleanupClosedDocument(uri: vscode.Uri): void {
    const key = uri.toString();
    this.clearDocumentDiagnostic(uri);
    this.pendingDocumentChecks.delete(key);
    this.checks.forgetWarning(key);
    disposeClosedDocumentState(uri);
  }

  private refreshOpenDocumentState(uri: vscode.Uri): void {
    const openDoc = findDocument(uri);
    if (!openDoc || openDoc.isDirty) return;
    if (isVisibleDocument(openDoc) || this.hasDiagnostic(openDoc.uri)) {
      void this.ensureExpectedEncoding(openDoc, { forceQueue: true });
    }
  }

  private queueCheck(key: string, document: vscode.TextDocument, allowOpenWarning: boolean): void {
    const pending = this.pendingDocumentChecks.get(key);
    this.pendingDocumentChecks.set(key, {
      document,
      allowOpenWarning: allowOpenWarning || pending?.allowOpenWarning === true,
    });
  }

  private async runSerializedDocumentCheck(
    document: vscode.TextDocument,
    options: { forceQueue?: boolean; allowOpenWarning?: boolean } = {},
  ): Promise<void> {
    const key = document.uri.toString();
    const forceQueue = options.forceQueue === true;
    const allowOpenWarning = options.allowOpenWarning !== false;
    if (!forceQueue && (this.checks.isReopening(key) || isOpeningDocument(document.uri))) return;
    if (this.activeDocumentChecks.has(key)) {
      this.queueCheck(key, document, allowOpenWarning);
      await this.activeDocumentChecks.get(key);
      return;
    }
    while (forceQueue && !this.checks.isReopening(key) && isOpeningDocument(document.uri)) {
      await waitForOpeningDocument(document.uri);
    }
    if (this.activeDocumentChecks.has(key)) {
      const latest = findDocument(document.uri) ?? document;
      this.queueCheck(key, latest, allowOpenWarning);
      await this.activeDocumentChecks.get(key);
      return;
    }
    const toasts: Array<() => Promise<void>> = [];
    const run = (async () => {
      let current: QueuedCheck | undefined = {
        document: findDocument(document.uri) ?? document,
        allowOpenWarning,
      };
      while (current) {
        this.pendingDocumentChecks.delete(key);
        const toast = await this.checks.run(current.document, current.allowOpenWarning);
        if (toast) toasts.push(toast);
        const queued = this.pendingDocumentChecks.get(key);
        current = queued
          ? {
              document: findDocument(queued.document.uri) ?? queued.document,
              allowOpenWarning: queued.allowOpenWarning,
            }
          : undefined;
      }
    })().finally(() => {
      this.activeDocumentChecks.delete(key);
    });
    this.activeDocumentChecks.set(key, run);
    try {
      await run;
    } finally {
      await Promise.allSettled(toasts.map((fn) => fn()));
    }
  }
}

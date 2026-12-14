import * as vscode from "vscode";
import { isReopenableEncoding } from "./rules.js";
import { configurationFor, resolveRule, type RuleMatch } from "./workspaceRules.js";
import {
  alignActiveComparison,
  autoReopenWithDetectedEncoding,
  clearAutoReopenFailure,
  clearFileEncodingInspection,
  currentFileInspection,
  type FileEncodingInspection,
  hasAutoReopenFailed,
  inspectFileDocument,
  isDocumentEncodingMatch,
  isInAutoAlignedComparison,
  isManualEncodingOverride,
  isOpeningDocument,
  markAutoReopenFailed,
} from "./editorEncoding.js";
import { findDocument, isVisibleDocument } from "./editorEncodingState.js";
import { DocumentEncodingWarnings, type WarningEvents } from "./documentEncodingWarnings.js";

type PendingWarning = (() => Promise<void>) | undefined;

interface CheckOptions {
  readonly allowOpenWarning: boolean;
  readonly depth: number;
}

interface CheckEvents extends WarningEvents {
  refreshAfterComparisonAlignment(document: vscode.TextDocument): void;
  cleanupClosedDocument(uri: vscode.Uri): void;
}

export class DocumentEncodingChecks {
  private readonly reopening = new Set<string>();
  private readonly warnings: DocumentEncodingWarnings;

  public constructor(private readonly events: CheckEvents) {
    this.warnings = new DocumentEncodingWarnings(events);
  }

  public isReopening(key: string): boolean {
    return this.reopening.has(key);
  }

  public forgetWarning(key: string): void {
    this.warnings.forget(key);
  }

  public clearWarnings(): void {
    this.warnings.clear();
  }

  public async run(
    document: vscode.TextDocument,
    allowOpenWarning = true,
    depth = 0,
  ): Promise<PendingWarning> {
    if (document.isClosed) {
      this.events.clearDocumentDiagnostic(document.uri);
      return undefined;
    }
    if (
      document.uri.scheme === "git" ||
      isInAutoAlignedComparison(document) ||
      document.uri.scheme !== "file"
    ) {
      await alignActiveComparison(document.uri);
      this.events.refreshAfterComparisonAlignment(document);
      return undefined;
    }
    if (!isVisibleDocument(document)) {
      this.events.updateDocumentState(document);
      return undefined;
    }

    const options = { allowOpenWarning, depth };
    const match = resolveRule(document.uri);
    if (match && !isDocumentEncodingMatch(document, match)) {
      return this.checkRuleMismatch(document, match, options);
    }
    return this.checkSavedBytes(document, options);
  }

  private retry(document: vscode.TextDocument, options: CheckOptions) {
    if (options.depth >= 1) return undefined;
    return this.run(document, options.allowOpenWarning, options.depth + 1);
  }

  private inspectionUnavailable(document: vscode.TextDocument): boolean {
    return !isVisibleDocument(document) ||
      this.reopening.has(document.uri.toString()) ||
      isOpeningDocument(document.uri);
  }

  private async checkRuleMismatch(
    currentDoc: vscode.TextDocument,
    initialMatch: RuleMatch,
    options: CheckOptions,
  ): Promise<PendingWarning> {
    let match: RuleMatch | undefined = initialMatch;
    const { allowOpenWarning } = options;
    const key = currentDoc.uri.toString();
    this.events.updateDocumentState(currentDoc);
    if (this.reopening.has(key) || isOpeningDocument(currentDoc.uri)) {
      return undefined;
    }
    if (isManualEncodingOverride(currentDoc.uri)) {
      if (!currentDoc.isDirty && isVisibleDocument(currentDoc)) {
        await inspectFileDocument(currentDoc);
        currentDoc = findDocument(currentDoc.uri) ?? currentDoc;
        if (currentDoc.isClosed) {
          this.events.clearDocumentDiagnostic(currentDoc.uri);
          return undefined;
        }
        this.events.updateDocumentState(currentDoc);
      }
      return undefined;
    }

    let ruleInspection: FileEncodingInspection | undefined;
    const initialVersion = currentDoc.version;
    if (!currentDoc.isDirty) {
      ruleInspection = await inspectFileDocument(currentDoc);
      currentDoc = findDocument(currentDoc.uri) ?? currentDoc;
      if (currentDoc.isClosed) {
        this.events.clearDocumentDiagnostic(currentDoc.uri);
        return undefined;
      }
      if (this.inspectionUnavailable(currentDoc) || isManualEncodingOverride(currentDoc.uri)) {
        this.events.updateDocumentState(currentDoc);
        return undefined;
      }
      match = resolveRule(currentDoc.uri);
      if (!match || isDocumentEncodingMatch(currentDoc, match)) {
        return this.retry(currentDoc, options);
      }
      this.events.updateDocumentState(currentDoc);
      ruleInspection = currentFileInspection(currentDoc) ?? ruleInspection;
    } else {
      ruleInspection = currentFileInspection(currentDoc);
    }

    if (ruleInspection?.ruleConfirmed === true) {
      const initialConfig = configurationFor(match.folder);
      const targetEncoding = match.rule.encoding;
      if (
        initialConfig.get("autoReopen", true) &&
        !currentDoc.isDirty &&
        currentDoc.version === initialVersion &&
        !hasAutoReopenFailed(currentDoc.uri, targetEncoding)
      ) {
        const reopened = await this.reopenForRule(currentDoc, targetEncoding, key);
        if (reopened === "handled") return undefined;
        if (reopened) currentDoc = reopened;
      }

      currentDoc = findDocument(currentDoc.uri) ?? currentDoc;
      if (currentDoc.isClosed) {
        this.events.clearDocumentDiagnostic(currentDoc.uri);
        return undefined;
      }
      if (!isVisibleDocument(currentDoc) || isManualEncodingOverride(currentDoc.uri)) {
        this.events.updateDocumentState(currentDoc);
        return undefined;
      }
      match = resolveRule(currentDoc.uri);
      if (!match || isDocumentEncodingMatch(currentDoc, match)) {
        return this.retry(currentDoc, options);
      }
      const latestRuleInspection = currentFileInspection(currentDoc) ?? ruleInspection;
      if (!currentDoc.isDirty && latestRuleInspection?.ruleConfirmed !== true) {
        return this.retry(currentDoc, options);
      }
      this.events.updateDocumentState(currentDoc);
      return this.warnings.buildRuleMismatchToast(currentDoc, match, allowOpenWarning);
    }

    if (
      !currentDoc.isDirty &&
      ruleInspection?.ruleConfirmed === false &&
      ruleInspection.status !== "ok"
    ) {
      return this.finishInspection(currentDoc, ruleInspection, options);
    }
    return this.warnings.buildUnconfirmedRuleToast(currentDoc, match, allowOpenWarning);
  }

  private async checkSavedBytes(
    currentDoc: vscode.TextDocument,
    options: CheckOptions,
  ): Promise<PendingWarning> {
    const key = currentDoc.uri.toString();
    if (this.inspectionUnavailable(currentDoc)) {
      this.events.updateDocumentState(currentDoc);
      return undefined;
    }
    const inspection = await inspectFileDocument(currentDoc);
    currentDoc = findDocument(currentDoc.uri) ?? currentDoc;
    if (currentDoc.isClosed) {
      this.events.clearDocumentDiagnostic(currentDoc.uri);
      return undefined;
    }
    if (this.inspectionUnavailable(currentDoc)) {
      this.events.updateDocumentState(currentDoc);
      return undefined;
    }
    const latestMatchAfterInspect = resolveRule(currentDoc.uri);
    if (
      latestMatchAfterInspect &&
      !isDocumentEncodingMatch(currentDoc, latestMatchAfterInspect) &&
      inspection?.ruleConfirmed !== false
    ) {
      return this.retry(currentDoc, options);
    }
    this.events.updateDocumentState(currentDoc);
    if (!inspection || inspection.status === "ok") {
      if (inspection?.status === "ok") this.warnings.forget(key);
      return undefined;
    }
    if (isManualEncodingOverride(currentDoc.uri)) {
      return undefined;
    }

    const latestFolder = vscode.workspace.getWorkspaceFolder?.(currentDoc.uri);
    const config = configurationFor(latestMatchAfterInspect?.folder ?? latestFolder ?? currentDoc.uri);
    const canAutoReopenDetected =
      inspection.status === "detectedMismatch" ||
      (inspection.status === "candidateMismatch" && inspection.basis === "guessed");
    if (
      !latestMatchAfterInspect &&
      canAutoReopenDetected &&
      inspection.detectedEncoding &&
      isReopenableEncoding(inspection.detectedEncoding) &&
      config.get("autoReopen", true) &&
      !currentDoc.isDirty &&
      !hasAutoReopenFailed(currentDoc.uri, inspection.detectedEncoding)
    ) {
      const reopened = await this.reopenForDetected(
        currentDoc,
        inspection.detectedEncoding,
        inspection.basis === "guessed" ? "guessed" : "detected",
        key,
      );
      if (reopened) return undefined;
    }

    currentDoc = findDocument(currentDoc.uri) ?? currentDoc;
    if (currentDoc.isClosed) {
      this.events.clearDocumentDiagnostic(currentDoc.uri);
      return undefined;
    }
    this.events.updateDocumentState(currentDoc);
    if (!isVisibleDocument(currentDoc) || isManualEncodingOverride(currentDoc.uri)) {
      return undefined;
    }
    return this.finishInspection(currentDoc, inspection, options);
  }

  private finishInspection(
    currentDoc: vscode.TextDocument,
    inspection: FileEncodingInspection,
    options: CheckOptions,
  ): PendingWarning | Promise<PendingWarning> {
    const key = currentDoc.uri.toString();
    const { allowOpenWarning } = options;
    const afterMatch = resolveRule(currentDoc.uri);
    const afterInspection = currentFileInspection(currentDoc) ?? inspection;
    if (
      afterMatch &&
      !isDocumentEncodingMatch(currentDoc, afterMatch) &&
      afterInspection?.ruleConfirmed !== false
    ) {
      return this.retry(currentDoc, options);
    }
    if (!afterInspection || afterInspection.status === "ok") {
      if (afterInspection?.status === "ok") this.warnings.forget(key);
      return undefined;
    }
    return this.warnings.buildInspectionMismatchToast(
      currentDoc,
      afterMatch,
      afterInspection,
      allowOpenWarning,
    );
  }

  private async reopenForRule(
    currentDoc: vscode.TextDocument,
    targetEncoding: string,
    key: string,
  ): Promise<vscode.TextDocument | "handled" | undefined> {
    this.reopening.add(key);
    const previousEncoding = currentDoc.encoding;
    let updatedDoc: vscode.TextDocument | undefined;
    try {
      const reopened = await vscode.workspace.openTextDocument(currentDoc.uri, {
        encoding: targetEncoding,
      });
      updatedDoc = reopened;
      if (reopened.isClosed) {
        this.events.clearDocumentDiagnostic(reopened.uri);
        return "handled";
      }
      if (
        reopened.encoding.toLowerCase() !== targetEncoding.toLowerCase() ||
        reopened.encoding.toLowerCase() === previousEncoding.toLowerCase()
      ) {
        markAutoReopenFailed(reopened.uri, targetEncoding);
        return updatedDoc;
      }
      clearFileEncodingInspection(reopened.uri);
      clearAutoReopenFailure(reopened.uri);
      if (isVisibleDocument(reopened)) await inspectFileDocument(reopened);
      if (reopened.isClosed) {
        this.events.clearDocumentDiagnostic(reopened.uri);
        return "handled";
      }
      this.warnings.forget(key);
      this.events.updateDocumentState(reopened);
      return "handled";
    } catch {
      markAutoReopenFailed(currentDoc.uri, targetEncoding);
      console.error("Auto Encoding: Failed to reopen document.");
      return updatedDoc;
    } finally {
      this.reopening.delete(key);
      const openAfter = findDocument(currentDoc.uri);
      if (!openAfter || openAfter.isClosed) {
        this.events.cleanupClosedDocument(currentDoc.uri);
      }
    }
  }

  private async reopenForDetected(
    currentDoc: vscode.TextDocument,
    detectedEncoding: string,
    basis: "detected" | "guessed",
    key: string,
  ): Promise<boolean> {
    this.reopening.add(key);
    try {
      const reopened = await autoReopenWithDetectedEncoding(currentDoc, detectedEncoding, basis);
      if (!reopened) return false;
      if (reopened.isClosed) {
        this.events.cleanupClosedDocument(reopened.uri);
        return true;
      }
      this.warnings.forget(key);
      this.events.updateDocumentState(reopened);
      return true;
    } catch {
      console.error("Auto Encoding: Failed to reopen document.");
      return false;
    } finally {
      this.reopening.delete(key);
      const openAfter = findDocument(currentDoc.uri);
      if (!openAfter || openAfter.isClosed) {
        this.events.cleanupClosedDocument(currentDoc.uri);
      }
    }
  }
}

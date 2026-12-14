import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ISO2022JP_ENCODING, encodingInfo, isSupportedEncoding } from "./rules.js";
import { configurationFor, resolveRule } from "./workspaceRules.js";
import {
  clearEncodingDetectionCache,
  clearFileEncodingInspection,
  currentFileInspection,
  type FileEncodingInspection,
  inspectActiveFile,
  inspectFileDocument,
  isDocumentEncodingMatch,
  reopenDocumentWithDetectedEncoding,
  reopenWithExpectedEncoding,
  UNCONFIRMED_RULE_MESSAGE,
} from "./editorEncoding.js";
import { findDocument, isVisibleDocument } from "./editorEncodingState.js";

function documentBasename(document: vscode.TextDocument): string {
  return path.basename(document.fileName || document.uri.fsPath || document.uri.path);
}

export interface WarningEvents {
  updateDocumentState(document: vscode.TextDocument): void;
  clearDocumentDiagnostic(uri: vscode.Uri): void;
  recheck(document: vscode.TextDocument): Promise<void>;
}

export class DocumentEncodingWarnings {
  private readonly warned = new Map<string, string>();

  public constructor(private readonly events: WarningEvents) {}

  public forget(key: string): void {
    this.warned.delete(key);
  }

  public clear(): void {
    this.warned.clear();
  }

  private reserve(key: string, warningKey: string): boolean {
    if (this.warned.get(key) === warningKey) return false;
    this.warned.set(key, warningKey);
    return true;
  }

  public buildRuleMismatchToast(
    currentDoc: vscode.TextDocument,
    match: NonNullable<ReturnType<typeof resolveRule>>,
    allowOpenWarning: boolean,
  ): (() => Promise<void>) | undefined {
    const key = currentDoc.uri.toString();
    const config = configurationFor(match.folder);
    if (!allowOpenWarning || currentDoc.isDirty || !config.get("warnOnOpen", true)) {
      return undefined;
    }
    const warningKey = `${currentDoc.encoding.toLowerCase()}:${match.rule.encoding.toLowerCase()}`;
    if (!this.reserve(key, warningKey)) return undefined;
    const action = t("Reopen with Expected Encoding");
    const notice = vscode.window.showWarningMessage(
      t(
        "{0} is open as {1}. The configured encoding rule is {2}.",
        documentBasename(currentDoc),
        encodingInfo(currentDoc.encoding).label,
        encodingInfo(match.rule.encoding).label,
      ),
      action,
    );
    return async () => {
      if ((await notice) !== action) return;
      const targetDoc = findDocument(currentDoc.uri) ?? currentDoc;
      if (targetDoc.isClosed) return;
      const latestMatch = resolveRule(targetDoc.uri);
      if (!latestMatch || isDocumentEncodingMatch(targetDoc, latestMatch)) {
        this.warned.delete(key);
        this.events.updateDocumentState(targetDoc);
        return;
      }
      await reopenWithExpectedEncoding(targetDoc, latestMatch);
      const updatedDoc = findDocument(currentDoc.uri) ?? targetDoc;
      if (updatedDoc.isClosed) {
        this.events.clearDocumentDiagnostic(updatedDoc.uri);
        return;
      }
      if (
        currentFileInspection(updatedDoc)?.status === "ok" &&
        isDocumentEncodingMatch(updatedDoc, latestMatch)
      ) {
        this.warned.delete(key);
      }
      this.events.updateDocumentState(updatedDoc);
    };
  }

  public buildUnconfirmedRuleToast(
    currentDoc: vscode.TextDocument,
    match: NonNullable<ReturnType<typeof resolveRule>>,
    allowOpenWarning: boolean,
  ): (() => Promise<void>) | undefined {
    const key = currentDoc.uri.toString();
    const config = configurationFor(match.folder);
    if (!allowOpenWarning || currentDoc.isDirty || !config.get("warnOnOpen", true)) {
      return undefined;
    }
    const warningKey = `unconfirmed:${currentDoc.encoding.toLowerCase()}:${match.rule.encoding.toLowerCase()}`;
    if (!this.reserve(key, warningKey)) return undefined;
    const targetRuleEncoding = match.rule.encoding;
    const convertAction = isSupportedEncoding(targetRuleEncoding)
      ? t("Convert to {0} and Save", encodingInfo(targetRuleEncoding).label)
      : undefined;
    const message = `${documentBasename(currentDoc)}: ${UNCONFIRMED_RULE_MESSAGE}`;
    const notice = convertAction
      ? vscode.window.showWarningMessage(message, convertAction)
      : vscode.window.showWarningMessage(message);
    return async () => {
      if (!convertAction || (await notice) !== convertAction) return;
      const targetDoc = findDocument(currentDoc.uri) ?? currentDoc;
      if (targetDoc.isClosed) return;
      const latestMatch = resolveRule(targetDoc.uri);
      if (!latestMatch || isDocumentEncodingMatch(targetDoc, latestMatch)) {
        this.warned.delete(key);
        this.events.updateDocumentState(targetDoc);
        return;
      }
      await vscode.commands.executeCommand(
        "autoEncoding.convertFile",
        targetDoc.uri,
        latestMatch.rule.encoding,
      );
    };
  }

  public buildInspectionMismatchToast(
    currentDoc: vscode.TextDocument,
    afterMatch: ReturnType<typeof resolveRule>,
    afterInspection: FileEncodingInspection,
    allowOpenWarning: boolean,
  ): (() => Promise<void>) | undefined {
    const key = currentDoc.uri.toString();
    const afterFolder = vscode.workspace.getWorkspaceFolder?.(currentDoc.uri);
    const afterConfig = configurationFor(afterMatch?.folder ?? afterFolder ?? currentDoc.uri);
    if (!allowOpenWarning || currentDoc.isDirty || !afterConfig.get("warnOnOpen", true)) {
      return undefined;
    }
    const warningKey = `${currentDoc.encoding.toLowerCase()}:${afterMatch?.rule.encoding.toLowerCase() ?? ""}:${afterInspection.ruleConfirmed ?? ""}:${afterInspection.status}:${afterInspection.detectedEncoding?.toLowerCase() ?? ""}:${afterInspection.candidates?.join(",") ?? ""}`;
    if (!this.reserve(key, warningKey)) return undefined;

    if (afterInspection.status === "candidateMismatch") return undefined;
    const detectedEncoding = afterInspection.status === "detectedMismatch"
      ? afterInspection.detectedEncoding
      : undefined;
    if (detectedEncoding?.toLowerCase() === ISO2022JP_ENCODING) {
      const message = t(
        "{0} is {1}. VS Code does not open this encoding natively; you can convert and save it as UTF-8, Shift JIS, etc.",
        documentBasename(currentDoc),
        encodingInfo(detectedEncoding).label,
      );
      return this.offerAction(message, t("Convert to UTF-8, etc. and Save"), async () => {
        const target = findDocument(currentDoc.uri) ?? currentDoc;
        if (!target.isClosed) await vscode.commands.executeCommand("autoEncoding.convertFile", target.uri);
      });
    }

    const detectedLabel = detectedEncoding ? encodingInfo(detectedEncoding).label : undefined;
    const message = mismatchMessage(currentDoc, afterMatch, detectedLabel);
    if (detectedEncoding && detectedLabel) {
      return this.offerAction(message, t("Reopen as {0}", detectedLabel), () =>
        this.reopenDetected(currentDoc, detectedEncoding, Boolean(afterMatch)),
      );
    }
    return this.offerAction(message, t("Inspect and Reopen"), () => this.inspectAfterWarning(currentDoc));
  }

  private offerAction(message: string, action: string, run: () => Promise<void>): () => Promise<void> {
    const notice = vscode.window.showWarningMessage(message, action);
    return async () => {
      if ((await notice) === action) await run();
    };
  }

  private async reopenDetected(
    currentDoc: vscode.TextDocument,
    detectedEncoding: string,
    hadRule: boolean,
  ): Promise<void> {
    const key = currentDoc.uri.toString();
    const targetDoc = findDocument(currentDoc.uri) ?? currentDoc;
    if (targetDoc.isClosed) return;
    if (targetDoc.isDirty) {
      await reopenDocumentWithDetectedEncoding(targetDoc, detectedEncoding, hadRule);
      return;
    }
    clearEncodingDetectionCache(targetDoc.uri);
    clearFileEncodingInspection(targetDoc.uri);
    const latestMatch = resolveRule(targetDoc.uri);
    const latestInspection = await inspectFileDocument(targetDoc);
    const latestDoc = findDocument(currentDoc.uri) ?? targetDoc;
    if (latestDoc.isClosed) {
      this.events.clearDocumentDiagnostic(latestDoc.uri);
      return;
    }
    if (
      !latestInspection ||
      latestInspection.status !== "detectedMismatch" ||
      latestInspection.detectedEncoding?.toLowerCase() !== detectedEncoding.toLowerCase()
    ) {
      this.warned.delete(key);
      this.events.updateDocumentState(latestDoc);
      if (
        isVisibleDocument(latestDoc) &&
        (latestInspection?.status !== "ok" ||
          (latestMatch && !isDocumentEncodingMatch(latestDoc, latestMatch)))
      ) {
        void this.events.recheck(latestDoc);
      }
      return;
    }
    const reopened = await reopenDocumentWithDetectedEncoding(
      latestDoc,
      detectedEncoding,
      Boolean(latestMatch),
    );
    const updatedDoc = reopened ?? findDocument(currentDoc.uri) ?? latestDoc;
    if (updatedDoc.isClosed) {
      this.events.clearDocumentDiagnostic(updatedDoc.uri);
      return;
    }
    this.events.updateDocumentState(updatedDoc);
  }

  private async inspectAfterWarning(currentDoc: vscode.TextDocument): Promise<void> {
    const key = currentDoc.uri.toString();
    const targetDoc = findDocument(currentDoc.uri) ?? currentDoc;
    if (targetDoc.isClosed) return;
    if (
      vscode.window.activeTextEditor?.document.uri.toString() !== targetDoc.uri.toString() &&
      typeof vscode.window.showTextDocument === "function"
    ) {
      await vscode.window.showTextDocument(targetDoc, { preserveFocus: false });
    }
    const activeDoc = findDocument(currentDoc.uri) ?? targetDoc;
    if (activeDoc.isClosed) {
      this.events.clearDocumentDiagnostic(activeDoc.uri);
      return;
    }
    await inspectActiveFile();
    const updatedDoc = findDocument(currentDoc.uri) ?? activeDoc;
    if (updatedDoc.isClosed) {
      this.events.clearDocumentDiagnostic(updatedDoc.uri);
      return;
    }
    if (currentFileInspection(updatedDoc)?.status === "ok") {
      this.warned.delete(key);
    }
    this.events.updateDocumentState(updatedDoc);
  }
}

function mismatchMessage(
  currentDoc: vscode.TextDocument,
  afterMatch: ReturnType<typeof resolveRule>,
  detectedLabel: string | undefined,
): string {
  const filename = documentBasename(currentDoc);
  const currentLabel = encodingInfo(currentDoc.encoding).label;
  const ruleMismatchedOnNotice = !!afterMatch && !isDocumentEncodingMatch(currentDoc, afterMatch);
  const expectedRuleLabel = afterMatch ? encodingInfo(afterMatch.rule.encoding).label : undefined;
  if (detectedLabel) {
    return afterMatch
      ? ruleMismatchedOnNotice && expectedRuleLabel !== undefined
        ? t(
            "{0} is open as {1} (rule: {2}), but its saved bytes appear to be {3}.",
            filename,
            currentLabel,
            expectedRuleLabel,
            detectedLabel,
          )
        : t(
            "{0} is open with the configured encoding {1}, but its saved bytes appear to be {2}.",
            filename,
            currentLabel,
            detectedLabel,
          )
      : t(
          "{0} is open as {1}, but its saved bytes appear to be {2}.",
          filename,
          currentLabel,
          detectedLabel,
        );
  }
  return afterMatch
    ? ruleMismatchedOnNotice && expectedRuleLabel !== undefined
      ? t(
          "{0} could not be decoded without loss using either the current encoding ({1}) or the configured rule ({2}).",
          filename,
          currentLabel,
          expectedRuleLabel,
        )
      : t(
          "{0} could not be decoded without loss using the configured encoding ({1}).",
          filename,
          currentLabel,
        )
    : t(
        "{0} could not be decoded without loss using the current encoding ({1}).",
        filename,
        currentLabel,
      );
}

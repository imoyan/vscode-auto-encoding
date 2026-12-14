import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { assessEncodingConversion } from "./conversionCore.js";
import { activeConversionState } from "./conversionBackup.js";
import { isDirty } from "./conversionResources.js";
import { type ConversionLocation, createCandidate, confirmSelection } from "./conversionCandidate.js";
import { readPinnedLocalFile } from "./pinnedLocalFile.js";
import { resolveRealPathWithin } from "./localPathSafety.js";
import { classifyEncoding, classifyLineEndings, detectUtf16Signal } from "./scanCore.js";
import { isManualEncodingOverride } from "./editorEncoding.js";
import {
  type ConversionSelection,
  confirmProtectedBackup,
  decodeSourcePreview,
  formatLineEndingSummary,
  pickConversionPreset,
  pickSingleSourceEncoding,
  skipReasonLabel,
} from "./conversionPrompts.js";
import {
  findOpenDocumentEncoding,
  resolveAutoSourceEncoding,
  vscodeCodec,
} from "./conversionSource.js";

interface FileOptions extends ConversionLocation {
  readonly context: vscode.ExtensionContext;
  readonly fileUri: vscode.Uri;
  readonly resolvedWritePath?: string;
  readonly standalone?: boolean;
  readonly autoDetectEncodings: readonly string[];
  readonly expectedEncodingFor: (uri: vscode.Uri) => string | undefined;
  readonly suppliedTargetEncoding?: string;
}

async function readSelectedFile(options: FileOptions) {
  const { fileUri, folderRealPath, workspaceRootRealPath, resolvedWritePath, maxFileSize } = options;
  const basename = path.basename(fileUri.fsPath);
  const resolvedPath =
    resolvedWritePath ?? (await resolveRealPathWithin(folderRealPath, fileUri.fsPath));
  if (!resolvedPath) {
    void vscode.window.showInformationMessage(
      t("{0}: Outside target scope or path could not be verified", basename),
    );
    return undefined;
  }
  const writeUri = vscode.Uri.file(resolvedPath);
  if (isDirty(fileUri, writeUri)) {
    void vscode.window.showWarningMessage(
      t("This file has unsaved changes. Please save the file before converting its encoding."),
    );
    return undefined;
  }
  try {
    const info = await vscode.workspace.fs.stat(writeUri);
    if (info.size > maxFileSize) {
      void vscode.window.showInformationMessage(t("{0}: Exceeds file size limit", basename));
      return undefined;
    }
    const read = await readPinnedLocalFile(
      workspaceRootRealPath,
      writeUri.fsPath,
      maxFileSize,
      () => isDirty(fileUri, writeUri),
    );
    if (!read) {
      void vscode.window.showInformationMessage(
        t("{0}: Unchecked (modifying or unreadable)", basename),
      );
      return undefined;
    }
    return { original: read.bytes, originalIdentity: read.identity, writeUri, basename };
  } catch {
    void vscode.window.showInformationMessage(t("{0}: Failed to read or inspect", basename));
    return undefined;
  }
}

type SelectedFile = NonNullable<Awaited<ReturnType<typeof readSelectedFile>>>;

async function selectEncodings(
  options: FileOptions,
  file: SelectedFile,
  classification: Awaited<ReturnType<typeof classifyEncoding>>,
) {
  const { expectedEncodingFor, suppliedTargetEncoding, fileUri } = options;
  const { original, writeUri, basename } = file;
  const openDocEncoding = findOpenDocumentEncoding(fileUri, writeUri);
  const manualOverride = isManualEncodingOverride(fileUri) || isManualEncodingOverride(writeUri);
  const fileRuleEncoding = expectedEncodingFor(fileUri)?.toLowerCase();

  const hints = { fileRuleEncoding, openDocEncoding, manualOverride };
  const resolveSource = (convertingEncoding: boolean) =>
    resolveAutoSourceEncoding(original, classification, {
      ...hints,
      convertingEncoding,
      allowRuleDisambiguation: false,
      isCancellationRequested: () => false,
    });
  let targetLineEnding: "lf" | "crlf" | undefined;
  let requestedTarget: string | undefined;

  if (suppliedTargetEncoding) {
    requestedTarget = suppliedTargetEncoding;
  } else {
    const previewAuto = await resolveSource(true);
    const currentEncodingHint =
      previewAuto.kind === "resolved" ? previewAuto.encoding : undefined;
    const currentEolLabel = formatLineEndingSummary(
      classifyLineEndings(original, currentEncodingHint ?? detectUtf16Signal(original)),
    );
    const sourcePreview = await decodeSourcePreview(original, currentEncodingHint);
    const preset = await pickConversionPreset({
      ruleEncoding: fileRuleEncoding,
      currentEncodingHint,
      currentEolLabel,
      sourcePreview,
    });
    if (!preset) return undefined;
    requestedTarget = preset.targetEncoding;
    targetLineEnding = preset.targetLineEnding;
  }

  const autoResolved = await resolveSource(Boolean(requestedTarget));
  const needsConfirmation = autoResolved.kind === "ambiguous";
  let sourceEncoding: string | undefined;
  if (autoResolved.kind === "resolved") {
    sourceEncoding = autoResolved.encoding;
  } else if (autoResolved.kind === "ambiguous") {
    const picked = await pickSingleSourceEncoding(original, classification, hints);
    if (picked.noneAvailable) {
      void vscode.window.showInformationMessage(`${basename}: ${skipReasonLabel("sourceMismatch")}`);
      return undefined;
    }
    sourceEncoding = picked.encoding;
  }
  if (!sourceEncoding) {
    return undefined;
  }

  const targetEncoding = requestedTarget ?? sourceEncoding;
  return { sourceEncoding, targetEncoding, targetLineEnding, needsConfirmation };
}

/** Inspects a single local file and builds a confirmed conversion selection. */
export async function selectSingleFileConversion(
  options: FileOptions,
): Promise<ConversionSelection | undefined> {
  const file = await readSelectedFile(options);
  if (!file) return undefined;
  const { original, originalIdentity, writeUri, basename } = file;
  const { autoDetectEncodings, context, fileUri } = options;
  const classification = await classifyEncoding(original, "utf8", vscodeCodec, {
    alternativeEncodings: autoDetectEncodings,
    allowNonCanonicalShiftJis: true,
  });
  if (classification.kind === "skip") {
    void vscode.window.showInformationMessage(`${basename}: ${skipReasonLabel("binary")}`);
    return undefined;
  }
  const state = activeConversionState(context);
  if (!(await confirmProtectedBackup(state))) {
    return undefined;
  }

  const encodings = await selectEncodings(options, file, classification);
  if (!encodings) return undefined;
  const { sourceEncoding, targetEncoding, targetLineEnding } = encodings;
  const assessment = await assessEncodingConversion(
    original,
    sourceEncoding,
    targetEncoding,
    vscodeCodec,
    undefined,
    targetLineEnding,
  );
  if (assessment.kind === "skipped") {
    void vscode.window.showInformationMessage(`${basename}: ${skipReasonLabel(assessment.reason)}`);
    return undefined;
  }

  const candidate = createCandidate({
    location: options,
    scope: options.standalone ? "standalone" : "file",
    fileUri,
    writeUri,
    original,
    originalIdentity,
    ...encodings,
    text: assessment.prepared.text,
  });
  return confirmSelection(state, "file", {
    selected: [candidate],
    sourceEncoding,
    targetEncoding,
    targetLineEnding,
  });
}

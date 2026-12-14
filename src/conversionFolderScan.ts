import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { assessEncodingConversion } from "./conversionCore.js";
import { isDirty } from "./conversionResources.js";
import { ENCODINGS, encodingInfo } from "./rules.js";
import { readPinnedLocalFile } from "./pinnedLocalFile.js";
import { resolveRealPathWithin } from "./localPathSafety.js";
import { classifyEncoding } from "./scanCore.js";
import { createCandidate, type ConversionLocation } from "./conversionCandidate.js";
import type { compileGlob } from "./boundedGlob.js";
import { DirectoryScanCursor } from "./directoryScanCursor.js";
import {
  AUTO_SOURCE,
  type ConversionCandidate,
  skipReasonLabel,
} from "./conversionPrompts.js";
import { resolveAutoSourceEncoding, vscodeCodec } from "./conversionSource.js";

export interface FolderScanResult {
  readonly candidates: ConversionCandidate[];
  readonly excluded: vscode.QuickPickItem[];
  readonly ambiguousCount: number;
  readonly cancelled: boolean;
  readonly exceededLimit: boolean;
}

export interface FolderScanOptions extends ConversionLocation {
  readonly maxFiles: number;
  readonly autoDetectEncodings: readonly string[];
  readonly exclusion: ReturnType<typeof compileGlob>;
  readonly selectedSource: string;
  readonly requestedTarget?: string;
  readonly targetLineEnding?: "lf" | "crlf";
  readonly expectedEncodingFor: (uri: vscode.Uri) => string | undefined;
}

async function listFiles(options: FolderScanOptions, token: vscode.CancellationToken) {
  const { folderUri, exclusion, maxFiles } = options;
  const cursor = new DirectoryScanCursor(folderUri.fsPath, (candidate, directory) => {
    const relative = path.relative(folderUri.fsPath, candidate).replaceAll(path.sep, "/");
    return exclusion.match(relative) || (directory && exclusion.match(`${relative}/`));
  });
  const foundUris: vscode.Uri[] = [];
  try {
    while (foundUris.length <= maxFiles && !token.isCancellationRequested) {
      const page = await cursor.peek(
        Math.min(500, maxFiles + 1 - foundUris.length),
        () => token.isCancellationRequested,
      );
      if (page.unreadable.length) throw new Error(t("Could not read target folder."));
      foundUris.push(...page.paths.map((name) => vscode.Uri.file(name)));
      cursor.commit(page.paths.length);
      if (page.complete) break;
    }
    return foundUris;
  } finally {
    await cursor.dispose();
  }
}

async function needsManualReview(
  original: Uint8Array,
  selectedSource: string,
  token: vscode.CancellationToken,
): Promise<boolean> {
  if (selectedSource === AUTO_SOURCE) return false;
  const useAllEncodings =
    selectedSource === "windows1252" || selectedSource === "iso88591";
  const classification = await classifyEncoding(original, selectedSource, vscodeCodec, {
    isCancellationRequested: () => token.isCancellationRequested,
    allowNonCanonicalShiftJis: true,
    ...(useAllEncodings
      ? {
          alternativeEncodings: ENCODINGS.map((encoding) => encoding.id).filter(
            (encoding) => encoding !== selectedSource,
          ),
        }
      : {}),
  });
  return classification.kind !== "match" && classification.kind !== "ascii";
}

type ScanEntry =
  | { kind: "candidate"; candidate: ConversionCandidate }
  | { kind: "excluded"; reason: string; ambiguous?: boolean }
  | { kind: "cancelled" };

async function inspectEntry(
  uri: vscode.Uri,
  options: FolderScanOptions,
  folderRuleEncoding: string | undefined,
  token: vscode.CancellationToken,
): Promise<ScanEntry> {
  const {
    folderRealPath,
    workspaceRootRealPath,
    maxFileSize,
    selectedSource,
    requestedTarget,
    targetLineEnding,
    expectedEncodingFor,
    autoDetectEncodings,
  } = options;
  const convertingEncoding = Boolean(requestedTarget);
  const resolvedPath = await resolveRealPathWithin(folderRealPath, uri.fsPath);
  if (!resolvedPath) {
    return { kind: "excluded", reason: t("Outside target scope or path could not be verified") };
  }
  const writeUri = vscode.Uri.file(resolvedPath);
  if (isDirty(uri, writeUri)) {
    return { kind: "excluded", reason: t("Has unsaved changes") };
  }
  const fileRuleEncoding = expectedEncodingFor(uri)?.toLowerCase();
  const isConflictingChildRule = Boolean(
    fileRuleEncoding &&
    requestedTarget &&
    fileRuleEncoding !== requestedTarget &&
    fileRuleEncoding !== folderRuleEncoding,
  );
  if (convertingEncoding && isConflictingChildRule) {
    return { kind: "excluded", reason: t("A different encoding rule applies") };
  }
  try {
    const info = await vscode.workspace.fs.stat(writeUri);
    if (info.size > maxFileSize) {
      return { kind: "excluded", reason: t("Exceeds file size limit") };
    }
    const read = await readPinnedLocalFile(
      workspaceRootRealPath,
      writeUri.fsPath,
      maxFileSize,
      () => isDirty(uri, writeUri) || token.isCancellationRequested,
    );
    if (!read) {
      return { kind: "excluded", reason: t("Unchecked (modifying or unreadable)") };
    }
    const original = read.bytes;
    let sourceEncoding = selectedSource;
    if (selectedSource === AUTO_SOURCE) {
      const autoClassification = await classifyEncoding(original, "utf8", vscodeCodec, {
        alternativeEncodings: autoDetectEncodings,
        allowNonCanonicalShiftJis: true,
        isCancellationRequested: () => token.isCancellationRequested,
      });
      if (token.isCancellationRequested) return { kind: "cancelled" };
      const resolved = await resolveAutoSourceEncoding(original, autoClassification, {
        convertingEncoding,
        fileRuleEncoding,
        manualOverride: false,
        allowRuleDisambiguation: true,
        isCancellationRequested: () => token.isCancellationRequested,
      });
      if (resolved.kind === "binary") return { kind: "excluded", reason: skipReasonLabel("binary") };
      if (resolved.kind === "ambiguous") {
        return { kind: "excluded", reason: t("Encoding could not be uniquely identified"), ambiguous: true };
      }
      sourceEncoding = resolved.encoding;
    }
    const targetEncoding = requestedTarget ?? sourceEncoding;
    const assessment = await assessEncodingConversion(
      original,
      sourceEncoding,
      targetEncoding,
      vscodeCodec,
      () => token.isCancellationRequested,
      targetLineEnding,
    );
    if (assessment.kind === "skipped") {
      return { kind: "excluded", reason: skipReasonLabel(assessment.reason) };
    }
    const needsConfirmation = await needsManualReview(original, selectedSource, token);
    const candidate = createCandidate({
      location: options,
      scope: "folder",
      fileUri: uri,
      writeUri,
      sourceEncoding,
      targetEncoding,
      targetLineEnding,
      original,
      originalIdentity: read.identity,
      text: assessment.prepared.text,
      needsConfirmation,
    });
    return { kind: "candidate", candidate };
  } catch {
    return { kind: "excluded", reason: t("Failed to read or inspect") };
  }
}

/** Scans a folder under size/count bounds and collects convertible candidates with exclusion reasons. */
export async function scanFolderConversionCandidates(
  options: FolderScanOptions,
): Promise<FolderScanResult> {
  const { folderUri, expectedEncodingFor, selectedSource, maxFiles } = options;
  const folderRuleEncoding = expectedEncodingFor(
    vscode.Uri.joinPath(folderUri, "__auto_encoding_probe__"),
  )?.toLowerCase();
  const excluded: vscode.QuickPickItem[] = [];
  let ambiguousCount = 0;
  const recordExcluded = (uri: vscode.Uri, reason: string): void => {
    excluded.push({
      label: path.relative(folderUri.fsPath, uri.fsPath).replaceAll(path.sep, "/"),
      description: reason,
    });
  };
  const scanTitle =
    selectedSource === AUTO_SOURCE
      ? t("Scanning files with auto-detection")
      : t("Scanning files as {0}", encodingInfo(selectedSource).label);

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: scanTitle,
      cancellable: true,
    },
    async (progress, token) => {
      progress.report({ message: t("Listing target files") });
      let uris: readonly vscode.Uri[];
      try {
        uris = await listFiles(options, token);
      } catch (error) {
        if (token.isCancellationRequested) {
          return { candidates: [], excluded, ambiguousCount, cancelled: true, exceededLimit: false };
        }
        throw error;
      }
      if (token.isCancellationRequested) {
        return { candidates: [], excluded, ambiguousCount, cancelled: true, exceededLimit: false };
      }
      if (uris.length > maxFiles) {
        return { candidates: [], excluded, ambiguousCount, cancelled: false, exceededLimit: true };
      }
      const found: ConversionCandidate[] = [];
      for (const [index, uri] of uris.entries()) {
        if (token.isCancellationRequested) break;
        progress.report({
          increment: 100 / uris.length,
          message: `${index + 1}/${uris.length}`,
        });
        const entry = await inspectEntry(uri, options, folderRuleEncoding, token);
        if (entry.kind === "cancelled") break;
        if (entry.kind === "candidate") {
          found.push(entry.candidate);
        } else {
          if (entry.ambiguous) ambiguousCount++;
          recordExcluded(uri, entry.reason);
        }
      }
      return {
        candidates: found,
        excluded,
        ambiguousCount,
        cancelled: token.isCancellationRequested,
        exceededLimit: false,
      };
    },
  );
}

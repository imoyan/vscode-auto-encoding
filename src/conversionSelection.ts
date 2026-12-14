import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { confirmSelection } from "./conversionCandidate.js";
import { activeConversionState } from "./conversionBackup.js";
import { isDirty } from "./conversionResources.js";
import { sanitizeAutoDetectEncodings } from "./rules.js";
import {
  resolveRealDirectory,
  resolveRealPathWithin,
  resolveStandaloneRegularFile,
} from "./localPathSafety.js";
import {
  DEFAULT_MAX_SCAN_FILES,
  DEFAULT_SCAN_EXCLUDE,
  configuredFileSizeLimit,
  configuredScanFileLimit,
} from "./fileLimits.js";
import { compileGlob } from "./boundedGlob.js";
import {
  AUTO_SOURCE,
  type ConversionCandidate,
  type ConversionSelection,
  confirmProtectedBackup,
  pickConversionPreset,
  pickFolder,
  pickFolderSourceEncoding,
} from "./conversionPrompts.js";
import { scanFolderConversionCandidates, type FolderScanResult, type FolderScanOptions } from "./conversionFolderScan.js";
import { selectSingleFileConversion } from "./conversionSingleFile.js";

export type { ConversionCandidate, ConversionSelection };

interface SelectionRequest {
  readonly context: vscode.ExtensionContext;
  readonly expectedEncodingFor: (uri: vscode.Uri) => string | undefined;
  readonly configurationFor: (scope: vscode.ConfigurationScope) => vscode.WorkspaceConfiguration;
  readonly suppliedUri?: vscode.Uri;
  readonly suppliedTargetEncoding?: string;
  readonly scope: "folder" | "file";
}

function readLimits(config: vscode.WorkspaceConfiguration) {
  const maxFileSize = configuredFileSizeLimit(config.get<number>("maxFileSizeKB", 5120));
  const autoDetectEncodings = sanitizeAutoDetectEncodings(
    config.get<unknown>("autoDetectEncodings"),
  );
  return { maxFileSize, autoDetectEncodings };
}

async function pickLocalFile(suppliedUri?: vscode.Uri) {
  const fileUri = suppliedUri ?? vscode.window.activeTextEditor?.document.uri ??
    (await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      title: t("Select a file to convert and save"),
    }))?.[0];
  if (!fileUri) return undefined;
  if (fileUri.scheme !== "file") {
    void vscode.window.showErrorMessage(t("Please select a saved local file."));
    return undefined;
  }
  if (isDirty(fileUri)) {
    void vscode.window.showWarningMessage(
      t("This file has unsaved changes. Please save the file before converting its encoding."),
    );
    return undefined;
  }
  try {
    if ((await vscode.workspace.fs.stat(fileUri)).type !== vscode.FileType.File) {
      throw new Error("not a regular file");
    }
  } catch {
    void vscode.window.showErrorMessage(
      t("Could not read the selected file. Please select a saved regular file."),
    );
    return undefined;
  }
  return fileUri;
}

async function selectStandaloneFile(fileUri: vscode.Uri, request: SelectionRequest) {
  const { context, expectedEncodingFor, suppliedTargetEncoding, configurationFor } = request;
  const standaloneFile = await resolveStandaloneRegularFile(fileUri.fsPath);
  if (!standaloneFile) {
    void vscode.window.showInformationMessage(
      t("{0}: Outside target scope or path could not be verified", path.basename(fileUri.fsPath)),
    );
    return undefined;
  }
  return selectSingleFileConversion({
    context,
    fileUri,
    folderUri: vscode.Uri.file(path.dirname(fileUri.fsPath)),
    folderRealPath: standaloneFile.parentRealPath,
    workspaceRootRealPath: standaloneFile.parentRealPath,
    resolvedWritePath: standaloneFile.fileRealPath,
    standalone: true,
    ...readLimits(configurationFor(fileUri)),
    expectedEncodingFor,
    suppliedTargetEncoding,
  });
}

async function resolveWorkspaceFolder(folderUri: vscode.Uri) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(folderUri);
  if (!workspaceFolder) {
    void vscode.window.showErrorMessage(t("Please select a folder inside an open workspace."));
    return undefined;
  }
  if (folderUri.scheme !== "file" || workspaceFolder.uri.scheme !== "file") {
    void vscode.window.showErrorMessage(t("File conversion is only available in local workspaces."));
    return undefined;
  }
  const workspaceRootRealPath = await resolveRealDirectory(workspaceFolder.uri.fsPath);
  const folderRealPath = workspaceRootRealPath
    ? await resolveRealPathWithin(workspaceRootRealPath, folderUri.fsPath)
    : undefined;
  if (!workspaceRootRealPath || !folderRealPath) {
    void vscode.window.showErrorMessage(
      t("Cannot convert because the selected folder resolves outside the workspace."),
    );
    return undefined;
  }
  return { folderUri, workspaceRootRealPath, folderRealPath, workspaceFolder };
}

/** Handles candidate inspection and confirmation only. Pre-write re-validation and writing are handled by ConversionManager. */
export async function selectConversion(
  request: SelectionRequest,
): Promise<ConversionSelection | undefined> {
  const { context, expectedEncodingFor, suppliedUri, suppliedTargetEncoding, scope } = request;
  let fileUri: vscode.Uri | undefined;
  if (scope === "file") {
    fileUri = await pickLocalFile(suppliedUri);
    if (!fileUri) return undefined;
    if (!vscode.workspace.getWorkspaceFolder(fileUri)) return selectStandaloneFile(fileUri, request);
  }
  const folderUri = fileUri
    ? vscode.Uri.file(path.dirname(fileUri.fsPath))
    : await pickFolder(suppliedUri);
  if (!folderUri) {
    return undefined;
  }
  const folder = await resolveWorkspaceFolder(folderUri);
  if (!folder) return undefined;
  const config = request.configurationFor(folder.workspaceFolder.uri);
  const { folderRealPath, workspaceRootRealPath } = folder;
  const { maxFileSize, autoDetectEncodings } = readLimits(config);

  if (fileUri) {
    return selectSingleFileConversion({
      context,
      fileUri,
      folderUri,
      folderRealPath,
      workspaceRootRealPath,
      maxFileSize,
      autoDetectEncodings,
      expectedEncodingFor,
      suppliedTargetEncoding,
    });
  }

  const state = activeConversionState(context);
  if (!(await confirmProtectedBackup(state))) {
    return undefined;
  }

  const probeUri = vscode.Uri.joinPath(folderUri, "__auto_encoding_probe__");
  const ruleTarget = suppliedTargetEncoding ?? expectedEncodingFor(probeUri)?.toLowerCase();
  const preset = suppliedTargetEncoding
    ? { targetEncoding: suppliedTargetEncoding, targetLineEnding: undefined }
    : await pickConversionPreset({ ruleEncoding: ruleTarget });
  if (!preset) {
    return undefined;
  }

  const requestedTarget = preset.targetEncoding;
  const targetLineEnding = preset.targetLineEnding;
  const maxFiles = configuredScanFileLimit(
    config.get<number>("maxScanFiles", DEFAULT_MAX_SCAN_FILES),
  );
  const exclude = config.get<string>("conversionExclude", DEFAULT_SCAN_EXCLUDE);
  const exclusion = compileGlob(exclude);

  const scan = await scanWithSourceSelection({
    folderUri,
    folderRealPath,
    workspaceRootRealPath,
    maxFiles,
    maxFileSize,
    autoDetectEncodings,
    exclusion,
    requestedTarget,
    targetLineEnding,
    expectedEncodingFor,
  });
  if (!scan) return undefined;
  const { scanResult, selectedSource } = scan;
  const candidates = scanResult.candidates;
  if (candidates.length === 0) {
    if (scanResult.excluded.length === 0) {
      void vscode.window.showInformationMessage(
        t("No files found to inspect. Please check the target folder and exclusion settings."),
      );
    }
    return undefined;
  }

  const selected = await vscode.window.showQuickPick(candidates, {
    canPickMany: true,
    matchOnDescription: true,
    matchOnDetail: true,
    placeHolder: t("Select only the files you want to convert"),
    title: t(
      "Conversion candidates: {0} ({1} requiring review are unchecked)",
      candidates.length,
      candidates.filter((candidate) => candidate.needsConfirmation).length,
    ),
  });
  if (!selected || selected.length === 0) {
    return undefined;
  }
  return confirmSelection(state, "folder", {
    selected,
    sourceEncoding: selectedSource,
    targetEncoding: requestedTarget ?? selectedSource,
    targetLineEnding,
  });
}

async function rescanReason(scanResult: FolderScanResult): Promise<string | undefined> {
  if (scanResult.candidates.length === 0 && scanResult.ambiguousCount > 0) {
    return t("Some files could not be uniquely identified automatically. Please select the source encoding.");
  }
  if (scanResult.excluded.length === 0) return undefined;
  const viewExcludedAction = t("View Excluded Reasons");
  const manualSourceAction = t("Specify Source Encoding & Rescan");
  const actions =
    scanResult.ambiguousCount > 0
      ? [viewExcludedAction, manualSourceAction]
      : [viewExcludedAction];
  const choice = await vscode.window.showInformationMessage(
    t(
      "Conversion candidates: {0} / Excluded: {1}. Files matching the exclusion glob are not listed.",
      scanResult.candidates.length,
      scanResult.excluded.length,
    ),
    ...actions,
  );
  if (choice === viewExcludedAction) {
    await vscode.window.showQuickPick(scanResult.excluded, {
      title: t("Excluded Files and Reasons (Read-only)"),
      matchOnDescription: true,
      placeHolder: t("Nothing is converted from this list. Close to proceed to candidate selection."),
    });
  }
  return choice === manualSourceAction
    ? t("Rescan the folder using the selected source encoding.")
    : undefined;
}

async function scanWithSourceSelection(options: Omit<FolderScanOptions, "selectedSource">) {
  const { maxFiles, requestedTarget, targetLineEnding } = options;
  const scan = async (selectedSource: string) => {
    const scanResult = await scanFolderConversionCandidates({ ...options, selectedSource });
    if (scanResult.cancelled) return undefined;
    if (scanResult.exceededLimit) {
      void vscode.window.showErrorMessage(
        t("The folder contains more than {0} files. Please narrow down the target folder.", maxFiles),
      );
      return undefined;
    }
    return { scanResult, selectedSource };
  };
  const initial = await scan(AUTO_SOURCE);
  if (!initial) return undefined;
  const reason = await rescanReason(initial.scanResult);
  if (!reason) return initial;
  const manualSource = await pickFolderSourceEncoding(
    t("Select Current Encoding"),
    targetLineEnding ? undefined : requestedTarget,
    reason,
    Boolean(requestedTarget),
  );
  return manualSource ? scan(manualSource) : undefined;
}

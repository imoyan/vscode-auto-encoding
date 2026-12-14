import { localChoice } from "./editorEncodingLocalSnapshot.js";
import { snapshotChoice, type SnapshotPlan } from "./editorEncodingSnapshot.js";
import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ISO2022JP_ENCODING, encodingInfo, isReopenableEncoding } from "./rules.js";
import { type RuleMatch, resolveRule, fileUriForResource } from "./workspaceRules.js";
import {
  type ActiveComparison,
  type ComparisonInput,
  type FileEncodingInspection,
  type SideResolution,
  findDocument,
  isDocumentEncodingMatch,
  isReopenableScheme,
  sameEncoding,
} from "./editorEncodingState.js";
import { comparisonLabel, loadedMultiDiffComparisons, sideName } from "./editorEncodingComparisonViews.js";
import { comparisonDisplayName, evaluateComparisonHealth } from "./editorEncodingComparisonStatus.js";
import { inspectFileDocument } from "./editorEncodingDetection.js";
import {
  canAlignAsciiCounterpart,
  resolveComparisonSides,
  resolveSingleSide,
} from "./editorEncodingComparison.js";
import {
  buildCandidatePreviews,
  describeDocumentLineEndings,
  iso2022JpPreviewFor,
} from "./editorEncodingInspectionPreview.js";

export const REOPEN_NOTE = t(
  "Reopen changes display only (does not modify files). To change the saved format, use Convert from the context menu.",
);
const FILE_INSPECT_NOTE = t(
  "Reopen changes display only (does not modify files). To change the saved format, choose Convert and Save.",
);

export type InspectAction =
  | "localSnapshot"
  | "snapshot"
  | "candidate"
  | "expected"
  | "choose"
  | "convertRule"
  | "convertFile"
  | "registerFile"
  | "registerFolder"
  | "original"
  | "modified"
  | "openWorkingFile"
  | "switchComparison";

interface InspectChoice extends vscode.QuickPickItem {
  readonly action: InspectAction;
  readonly encoding?: string;
}

function inspectableCandidates(
  resolutions: readonly SideResolution[],
  fileInspection?: FileEncodingInspection,
): string[] {
  const fromSides = resolutions.flatMap((res) =>
    (!res.encoding || res.basis === "guessed") && res.candidates ? res.candidates : [],
  );
  const fromFile =
    fileInspection?.basis === "guessed" && fileInspection.candidates
      ? fileInspection.candidates
      : [];
  return [...new Set([...fromSides, ...fromFile])];
}

export function candidateTargetsFor(
  comparison: ComparisonInput,
  resolutions: readonly SideResolution[],
  candidate: string,
): vscode.Uri[] {
  const pairs: [vscode.Uri, SideResolution | undefined][] = [
    [comparison.original, resolutions[0]],
    [comparison.modified, resolutions[1]],
  ];
  const direct = pairs
    .filter(
      ([uri, res]) =>
        isReopenableScheme(uri.scheme) &&
        (!res?.encoding || res.basis === "guessed") &&
        res?.candidates?.includes(candidate) === true,
    )
    .map(([uri]) => uri);
  if (direct.length === 0) return [];
  for (const [uri, res] of pairs) {
    if (
      isReopenableScheme(uri.scheme) &&
      !res?.encoding &&
      res?.ascii &&
      canAlignAsciiCounterpart(candidate, res.empty === true) &&
      !direct.some((entry) => entry.toString() === uri.toString())
    ) {
      direct.push(uri);
    }
  }
  return direct;
}

function expectedActionLabel(
  resolutions: readonly SideResolution[],
  match: RuleMatch | undefined,
): string {
  const encodings = [...new Set(resolutions.flatMap((res) => (res.encoding ? [res.encoding] : [])))];
  const [firstEncoding, secondEncoding] = encodings;
  if (
    resolutions.some((res) => res.keepCurrentEncoding) &&
    encodings.length === 1 &&
    firstEncoding !== undefined
  ) {
    return t("$(check) Reopen detected side as {0}", encodingInfo(firstEncoding).label);
  }
  if (encodings.length === 2 && firstEncoding !== undefined && secondEncoding !== undefined) {
    return t(
      "$(check) Reopen with detected encodings (Left: {0} / Right: {1})",
      encodingInfo(firstEncoding).label,
      encodingInfo(secondEncoding).label,
    );
  }
  const single = firstEncoding ?? match?.rule.encoding ?? "utf8";
  const label = encodingInfo(single).label;
  if (match && !resolutions.some((res) => res.actualMismatch)) {
    return t("$(check) Reopen with expected encoding ({0})", label);
  }
  if (resolutions.some((res) => res.basis === "openFile")) {
    return t("$(check) Reopen with working file encoding ({0})", label);
  }
  return t("$(check) Reopen with auto-detected encoding ({0})", label);
}

function describeBasisTitle(options: {
  readonly resolutions: readonly SideResolution[];
  readonly match: RuleMatch | undefined;
  readonly mismatched: boolean;
  readonly candidates: readonly string[];
  readonly decodeLoss: boolean;
  readonly estimated: boolean;
}): string {
  const { resolutions, match, mismatched, candidates, decodeLoss, estimated } = options;
  if (candidates.length > 0 && !estimated) {
    const list = candidates.map((id) => encodingInfo(id).label).join(" / ");
    return match
      ? t("Rule: {0} (mismatch · candidates: {1})", encodingInfo(match.rule.encoding).label, list)
      : t("Candidates: {0} (no rule)", list);
  }
  if (decodeLoss) {
    return match
      ? t("Rule: {0} (mismatch · decode loss)", encodingInfo(match.rule.encoding).label)
      : t("Could not decode without loss in current encoding (no rule)");
  }
  if (match) {
    return mismatched
      ? t("Rule: {0} (mismatch)", encodingInfo(match.rule.encoding).label)
      : t("Rule: {0} (matched)", encodingInfo(match.rule.encoding).label);
  }
  if (estimated && candidates.length > 0) {
    const list = candidates.map((id) => encodingInfo(id).label).join(" / ");
    return t("Estimated from candidates: {0} (no rule)", list);
  }
  if (resolutions.some((res) => res.basis === "openFile")) {
    return t("Inherited from working file (no rule)");
  }
  if (
    resolutions.some(
      (res) => res.basis === "detected" && res.encoding && (res.encoding !== "utf8" || mismatched),
    )
  ) {
    return t("Auto-detected (no rule)");
  }
  return t("Encoding rule: none");
}

function inspectionFileUri(uri: vscode.Uri, comparison: ActiveComparison | undefined): vscode.Uri {
  if (!comparison || isReopenableScheme(uri.scheme)) return fileUriForResource(uri);
  const paired = [comparison.modified, comparison.original].find((side) =>
    isReopenableScheme(side.scheme),
  );
  return paired ? fileUriForResource(paired) : uri;
}

export async function pickInspectionAction(
  document: vscode.TextDocument,
  comparison: ActiveComparison | undefined,
  effectiveMultiDiffs: readonly ActiveComparison[],
  options: { snapshot?: SnapshotPlan; canPreviewLocalSnapshot: boolean },
) {
  const details = await describeDocumentLineEndings(document);
  const resolutions = comparison
    ? await resolveComparisonSides(comparison)
    : [await resolveSingleSide(document.uri)];
  const fileInspection =
    !comparison && document.uri.scheme === "file" ? await inspectFileDocument(document) : undefined;
  const decodeLoss = !comparison && fileInspection?.status === "decodeLoss";
  const match =
    resolveRule(document.uri) ??
    (comparison ? (resolveRule(comparison.modified) ?? resolveRule(comparison.original)) : undefined);
  const fileUri = inspectionFileUri(document.uri, comparison);
  const name = comparison
    ? comparisonDisplayName(comparison)
    : path.basename(fileUri.fsPath || fileUri.path || document.fileName);
  const iso2022JpDetected =
    !comparison &&
    fileInspection?.status === "detectedMismatch" &&
    fileInspection.detectedEncoding?.toLowerCase() === ISO2022JP_ENCODING;
  const mismatched = comparison
    ? ([comparison.original, comparison.modified] as const).some((uri, idx) => {
        if (!isReopenableScheme(uri.scheme)) return false;
        const expected = resolutions[idx]?.encoding;
        const doc = findDocument(uri);
        return (
          !!expected && isReopenableEncoding(expected) && !!doc && !sameEncoding(doc.encoding, expected)
        );
      })
    : (() => {
        const resolution = resolutions[0];
        const expected = resolution?.keepCurrentEncoding
          ? undefined
          : (resolution?.encoding ?? match?.rule.encoding);
        return (
          !!expected && isReopenableEncoding(expected) && !sameEncoding(document.encoding, expected)
        );
      })();
  const candidates = inspectableCandidates(resolutions, fileInspection);
  const isEstimated =
    !mismatched &&
    (resolutions.some((res) => res.basis === "guessed") || fileInspection?.basis === "guessed");
  const rankedCandidates = await buildCandidatePreviews(document, comparison, resolutions, candidates);
  const orderedCandidates = rankedCandidates?.ordered ?? candidates;
  const ruleMismatch = match
    ? comparison
      ? [comparison.original, comparison.modified].some((uri) => {
          const sideRule = resolveRule(uri);
          const doc = findDocument(uri);
          return !!sideRule && !!doc && !sameEncoding(doc.encoding, sideRule.rule.encoding);
        })
      : !isDocumentEncodingMatch(document, match)
    : false;
  const ruleText = describeBasisTitle({
    resolutions,
    match,
    mismatched: mismatched || ruleMismatch,
    candidates: orderedCandidates,
    decodeLoss,
    estimated: isEstimated,
  });
  const ruleSource = match ? ` | ${t("Source: {0} / {1}", match.folder.name, match.rule.pattern)}` : "";
  const state = comparison
    ? comparisonLabel(comparison)
    : document.uri.scheme === "git"
      ? t("Git: {0}", encodingInfo(document.encoding).label)
      : t("Current: {0}", encodingInfo(document.encoding).label);

  const isLocalFile = fileUri.scheme === "file";
  const inWorkspaceFile = isLocalFile && Boolean(vscode.workspace.getWorkspaceFolder(fileUri));
  const iso2022JpConvertUri = iso2022JpDetected && isLocalFile && document.uri.scheme === "file"
    ? fileUri
    : comparisonConversionTarget(comparison, resolutions);
  const choices: InspectChoice[] = [];
  if (options.snapshot) choices.push({ action: "snapshot", ...snapshotChoice(options.snapshot) });
  if (options.canPreviewLocalSnapshot) choices.push(localChoice());
  if (iso2022JpConvertUri) {
    const iso2022JpPreview = await iso2022JpPreviewFor(iso2022JpConvertUri);
    choices.push({
      action: "convertFile",
      label: t("$(replace) Convert and Save from ISO-2022-JP (JIS) to UTF-8, etc...."),
      description: t(
        "Recommended because VS Code cannot open this encoding natively (with local backup and Undo)",
      ),
      ...(iso2022JpPreview ? { detail: iso2022JpPreview } : {}),
    });
  }
  addReopenChoices(choices, {
    document, comparison, resolutions, orderedCandidates, rankedCandidates, mismatched, match,
  });
  addFileChoices(choices, {
    document, comparison, isLocalFile, inWorkspaceFile, match, fileInspection, iso2022JpDetected,
  });
  if (comparison) addComparisonChoices(choices, comparison, effectiveMultiDiffs);
  const selected = await vscode.window.showQuickPick<InspectChoice>(choices, {
    title: `${name}: ${state} | ${details} | ${ruleText}${ruleSource}`,
    placeHolder:
      !comparison && document.uri.scheme === "file" && isLocalFile ? FILE_INSPECT_NOTE : REOPEN_NOTE,
  });
  return { selected, match, resolutions, fileUri, iso2022JpConvertUri };
}

function comparisonConversionTarget(
  comparison: ActiveComparison | undefined,
  resolutions: readonly SideResolution[],
): vscode.Uri | undefined {
  if (!comparison) return undefined;
  if (comparison.modified.scheme === "file" && resolutions[1]?.encoding?.toLowerCase() === ISO2022JP_ENCODING) {
    return comparison.modified;
  }
  if (comparison.original.scheme === "file" && resolutions[0]?.encoding?.toLowerCase() === ISO2022JP_ENCODING) {
    return comparison.original;
  }
  return undefined;
}

function hasVirtualSide(comparison: ActiveComparison): boolean {
  return !isReopenableScheme(comparison.original.scheme) ||
    !isReopenableScheme(comparison.modified.scheme);
}

function addReopenChoices(choices: InspectChoice[], options: {
  readonly document: vscode.TextDocument;
  readonly comparison: ActiveComparison | undefined;
  readonly resolutions: readonly SideResolution[];
  readonly orderedCandidates: readonly string[];
  readonly rankedCandidates: Awaited<ReturnType<typeof buildCandidatePreviews>>;
  readonly mismatched: boolean;
  readonly match: RuleMatch | undefined;
}): void {
  const { document, comparison, resolutions, orderedCandidates, rankedCandidates, mismatched, match } = options;
  for (const candidate of orderedCandidates) {
    const targets = comparison
      ? candidateTargetsFor(comparison, resolutions, candidate)
      : [document.uri];
    const [onlyTarget] = targets;
    const targetDesc = comparison
      ? targets.length === 1 && onlyTarget !== undefined
        ? t(
            "{0} only · keep diff view (no save)",
            onlyTarget.toString() === comparison.original.toString()
              ? sideName(comparison, "original")
              : sideName(comparison, "modified"),
          )
        : t("Both sides · keep diff view (no save)")
      : t("Display only (no save)");
    const ranked = rankedCandidates?.byEncoding.get(candidate);
    const isCurrentCandidate = comparison
      ? targets.length > 0 &&
        targets.every((targetUri) => sameEncoding(findDocument(targetUri)?.encoding, candidate))
      : sameEncoding(document.encoding, candidate);
    const descParts = [
      ranked?.likely ? t("Likely") : undefined,
      isCurrentCandidate ? t("Current encoding") : undefined,
      targetDesc,
    ].filter((part): part is string => Boolean(part));
    choices.push({
      action: "candidate",
      encoding: candidate,
      label: t("$(sparkle) Candidate: Reopen as {0}", encodingInfo(candidate).label),
      description: descParts.join(" · "),
      ...(ranked?.preview ? { detail: ranked.preview } : {}),
    });
  }
  let description = t("Display only");
  if (comparison) {
    description = hasVirtualSide(comparison)
      ? t("Working / Git side only · keep diff view")
      : t("Both sides · keep diff view");
  }
  if (mismatched) {
    choices.push({
      action: "expected",
      label: expectedActionLabel(resolutions, match),
      description: comparison && !hasVirtualSide(comparison) && resolutions.some((res) => res.keepCurrentEncoding)
        ? t("Keep diff view (no save)")
        : description,
    });
  }
  choices.push({
    action: "choose",
    label: t("$(symbol-text) Reopen with Another Encoding (no save)"),
    description,
  });
}

function addFileChoices(choices: InspectChoice[], options: {
  readonly document: vscode.TextDocument;
  readonly comparison: ActiveComparison | undefined;
  readonly isLocalFile: boolean;
  readonly inWorkspaceFile: boolean;
  readonly match: RuleMatch | undefined;
  readonly fileInspection: FileEncodingInspection | undefined;
  readonly iso2022JpDetected: boolean;
}): void {
  const { document, comparison, isLocalFile, inWorkspaceFile, match, fileInspection, iso2022JpDetected } = options;
  if (isLocalFile && !comparison && document.uri.scheme === "file") {
    if (
      inWorkspaceFile &&
      match &&
      (fileInspection?.ruleConfirmed === false ||
        (!isDocumentEncodingMatch(document, match) && fileInspection?.ruleConfirmed !== true))
    ) {
      const expectedLabel = encodingInfo(match.rule.encoding).label;
      choices.push({
        action: "convertRule",
        encoding: match.rule.encoding,
        label: t("$(replace) Convert and Save to Configured Encoding ({0})...", expectedLabel),
        description: t("Rewrites the file with local backup and Undo"),
      });
    }
    if (!iso2022JpDetected) {
      choices.push({
        action: "convertFile",
        label: t("$(replace) Convert and Save Encoding / Line Endings..."),
        description: t("Rewrites the file with local backup and Undo"),
      });
    }
  }
  if (inWorkspaceFile) {
    choices.push(
      {
        action: "registerFile",
        label: t("$(pin) Set Encoding Rule for This File"),
        description: t("Also preserved in Git comparisons"),
      },
      {
        action: "registerFolder",
        label: t("$(folder) Set Encoding Rule for This Folder"),
        description: t("Applies to files under this folder and Git comparisons"),
        detail: comparison && hasVirtualSide(comparison)
          ? t("Only working files and Git versions can be reopened. Virtual snapshots stay unchanged.")
          : undefined,
      },
    );
  }
}

function addComparisonChoices(
  choices: InspectChoice[],
  comparison: ActiveComparison,
  effectiveMultiDiffs: readonly ActiveComparison[],
): void {
  const reopenableOriginal = isReopenableScheme(comparison.original.scheme);
  const reopenableModified = isReopenableScheme(comparison.modified.scheme);
  if (reopenableOriginal) {
    choices.push({
      action: "original",
      label: t("$(arrow-left) Reopen {0} with Another Encoding", sideName(comparison, "original")),
      description: t("For inspecting intentional encoding conversion commits"),
    });
  }
  if (reopenableModified) {
    choices.push({
      action: "modified",
      label: t("$(arrow-right) Reopen {0} with Another Encoding", sideName(comparison, "modified")),
      description: t("For inspecting intentional encoding conversion commits"),
    });
  }
  const workingFileUri =
    comparison.modified.scheme === "file"
      ? comparison.modified
      : comparison.original.scheme === "file"
        ? comparison.original
        : undefined;
  if (workingFileUri && (comparison.multiDiff || !reopenableOriginal || !reopenableModified)) {
    choices.push({
      action: "openWorkingFile",
      label: t("$(go-to-file) Open Working File in Standard Editor"),
      description: t(
        "Open as a standalone editor when multi-file diff or virtual snapshot is hard to read",
      ),
    });
  }
  const loadedMultiDiffs = comparison.multiDiff
    ? loadedMultiDiffComparisons(effectiveMultiDiffs, comparison)
    : [];
  if (loadedMultiDiffs.length > 1) {
    const evaluated = loadedMultiDiffs.map((entry) => ({
      entry,
      health: evaluateComparisonHealth(entry),
    }));
    const attentionCount = evaluated.filter((item) => item.health.warn).length;
    const encodingLabels = [
      ...new Set(
        evaluated.flatMap((item) => item.health.encodings.map((id) => encodingInfo(id).label)),
      ),
    ];
    choices.push({
      action: "switchComparison",
      label:
        attentionCount > 0
          ? t(
              "$(files) Switch File in Multi-File Diff ({0} needing attention / {1} files)",
              attentionCount,
              loadedMultiDiffs.length,
            )
          : encodingLabels.length > 1
            ? t(
                "$(files) Switch File in Multi-File Diff ({0} files · {1} encodings)",
                loadedMultiDiffs.length,
                encodingLabels.length,
              )
            : t("$(files) Switch File in Multi-File Diff ({0} files)", loadedMultiDiffs.length),
      ...(encodingLabels.length > 0 ? { description: encodingLabels.join(" · ") } : {}),
    });
  }
}

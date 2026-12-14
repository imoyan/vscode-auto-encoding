import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ISO2022JP_ENCODING, encodingInfo, isReopenableEncoding } from "./rules.js";
import { type RuleMatch, resolveRule, fileUriForResource } from "./workspaceRules.js";
import {
  UNCONFIRMED_RULE_MESSAGE,
  type ActiveComparison,
  type ComparisonInput,
  type SideResolution,
  findDocument,
  isDocumentEncodingMatch,
  isReopenableScheme,
  sameEncoding,
  uniqueCandidates,
} from "./editorEncodingState.js";
import {
  activeMultiDiffComparisons,
  comparisonLabel,
  loadedMultiDiffComparisons,
  sameComparison,
} from "./editorEncodingComparisonViews.js";
import { currentSideResolution } from "./editorEncodingComparison.js";

function comparisonStatusSuffix(
  hasIso2022JpSide: boolean,
  ruleMatch: RuleMatch | undefined,
  candidates: readonly string[],
): string {
  if (hasIso2022JpSide) return ` (${t("ISO-2022-JP detected")})`;
  if (!ruleMatch && candidates.length > 0) return ` (${t("candidates")})`;
  return "";
}

function comparisonBasisLine(
  ruleMatch: RuleMatch | undefined,
  candidates: readonly string[],
  resolutions: readonly SideResolution[],
): string {
  if (ruleMatch) {
    return t(
      "Encoding rule: {0} ({1})",
      encodingInfo(ruleMatch.rule.encoding).label,
      ruleMatch.rule.pattern,
    );
  }
  if (candidates.length > 0) {
    const candidateLabels = candidates.map((id) => encodingInfo(id).label).join(" / ");
    return t("Encoding rule: none (candidates: {0})", candidateLabels);
  }
  if (resolutions.some((res) => res.basis === "openFile")) {
    return t("Encoding rule: none (inherited from open working file)");
  }
  if (resolutions.some((res) => res.basis === "guessed")) {
    const guessedLabels = [
      ...new Set(
        resolutions.flatMap((res) => (res.basis === "guessed" && res.candidates ? res.candidates : [])),
      ),
    ]
      .map((id) => encodingInfo(id).label)
      .join(" / ");
    return t("Encoding rule: none (estimated from candidates: {0})", guessedLabels);
  }
  if (resolutions.some((res) => res.basis === "detected")) {
    return t("Encoding rule: none (auto-detected from bytes)");
  }
  return t("Encoding rule: none");
}

function singleGitBasisLine(res: SideResolution): string {
  if (res.basis === "openFile") {
    return t("Displaying Git view using the open working file's encoding (no rule).");
  }
  if (res.basis === "guessed") {
    const labels = (res.candidates ?? []).map((id) => encodingInfo(id).label).join(" / ");
    return t(
      "Displaying Git view using the most likely encoding estimated from candidates ({0}) (no rule).",
      labels,
    );
  }
  if (res.basis === "detected") {
    return t("Displaying Git view using the encoding auto-detected from bytes (no rule).");
  }
  return t("No encoding rule is configured for this Git file.");
}

export interface ComparisonHealth {
  readonly warn: boolean;
  readonly suffix: string;
  readonly ruleMatch: RuleMatch | undefined;
  readonly candidates: readonly string[];
  readonly hasVirtualSide: boolean;
  readonly hasIso2022JpSide: boolean;
  readonly targetMismatch: boolean;
  readonly ruleMismatch: boolean;
  readonly sidesDiffer: boolean;
  readonly unconfirmedWorkingFile: boolean;
  readonly resolutions: readonly SideResolution[];
  readonly encodings: readonly string[];
}

export function comparisonDisplayName(input: ComparisonInput): string {
  const target =
    input.modified.scheme === "file" || input.modified.scheme === "git"
      ? fileUriForResource(input.modified)
      : fileUriForResource(input.original);
  return path.basename(target.fsPath || target.path || input.modified.path || input.original.path);
}

export function evaluateComparisonHealth(comparison: ComparisonInput): ComparisonHealth {
  const [leftUri, rightUri] = [comparison.original, comparison.modified];
  const sides = [
    {
      uri: leftUri,
      doc: findDocument(leftUri),
      res: currentSideResolution(leftUri, rightUri),
      directMatch: resolveRule(leftUri),
    },
    {
      uri: rightUri,
      doc: findDocument(rightUri),
      res: currentSideResolution(rightUri, leftUri),
      directMatch: resolveRule(rightUri),
    },
  ] as const;
  const candidates = uniqueCandidates(sides.map((side) => side.res));
  const hasVirtualSide = sides.some((side) => !isReopenableScheme(side.uri.scheme));
  const hasIso2022JpSide = sides.some(
    (side) => side.res.encoding?.toLowerCase() === ISO2022JP_ENCODING,
  );
  const targetMismatch = sides.some(
    (side) =>
      isReopenableScheme(side.uri.scheme) &&
      side.res.encoding &&
      isReopenableEncoding(side.res.encoding) &&
      side.doc &&
      !sameEncoding(side.doc.encoding, side.res.encoding),
  );
  const ruleMismatch = sides.some(
    (side) =>
      isReopenableScheme(side.uri.scheme) &&
      side.directMatch &&
      side.doc &&
      !sameEncoding(side.doc.encoding, side.directMatch.rule.encoding),
  );
  const sidesDiffer =
    !!sides[0].doc && !!sides[1].doc && !sameEncoding(sides[0].doc.encoding, sides[1].doc.encoding);
  const unconfirmedWorkingFile = sides.some(
    (side) => side.res.keepCurrentEncoding && side.doc && !side.doc.isDirty,
  );
  const warn =
    hasIso2022JpSide ||
    candidates.length > 0 ||
    targetMismatch ||
    ruleMismatch ||
    sidesDiffer ||
    unconfirmedWorkingFile;
  const ruleMatch =
    sides.find((side) => side.directMatch)?.directMatch ??
    sides.find((side) => side.res.match)?.res.match;
  const suffix = comparisonStatusSuffix(hasIso2022JpSide, ruleMatch, candidates);
  const encodings = [
    ...new Set(
      sides
        .map((side) => side.doc?.encoding.toLowerCase())
        .filter((encoding): encoding is string => Boolean(encoding)),
    ),
  ];
  return {
    warn,
    suffix,
    ruleMatch,
    candidates,
    hasVirtualSide,
    hasIso2022JpSide,
    targetMismatch,
    ruleMismatch,
    sidesDiffer,
    unconfirmedWorkingFile,
    resolutions: sides.map((side) => side.res),
    encodings,
  };
}

const MAX_TOOLTIP_MULTI_DIFF_FILES = 8;

function summarizeMultiDiff(
  active: ActiveComparison,
  multiDiffs: readonly ActiveComparison[],
): {
  readonly otherAttentionCount: number;
  readonly distinctEncodingCount: number;
  readonly summarySuffix: string;
  readonly breakdownLines: readonly string[];
} {
  const entries: Array<{
    readonly comparison: ActiveComparison;
    readonly health: ComparisonHealth;
    readonly isActive: boolean;
  }> = [];
  const distinctEncodings = new Set<string>();
  let otherAttentionCount = 0;

  for (const entry of loadedMultiDiffComparisons(multiDiffs, active)) {
    const health = evaluateComparisonHealth(entry);
    for (const encoding of health.encodings) {
      distinctEncodings.add(encoding);
    }
    const isActive = sameComparison(entry, active);
    if (!isActive && health.warn) {
      otherAttentionCount += 1;
    }
    entries.push({ comparison: entry, health, isActive });
  }

  const distinctEncodingCount = distinctEncodings.size;
  let summarySuffix = "";
  if (otherAttentionCount > 0 && distinctEncodingCount > 1) {
    summarySuffix =
      otherAttentionCount === 1
        ? ` (${t("+1 warning · {0} encodings", distinctEncodingCount)})`
        : ` (${t("+{0} warnings · {1} encodings", otherAttentionCount, distinctEncodingCount)})`;
  } else if (otherAttentionCount > 0) {
    summarySuffix =
      otherAttentionCount === 1
        ? ` (${t("+1 warning")})`
        : ` (${t("+{0} warnings", otherAttentionCount)})`;
  } else if (distinctEncodingCount > 1) {
    summarySuffix = ` (${t("{0} encodings", distinctEncodingCount)})`;
  }

  const ordered = [...entries].sort((a, b) => {
    if (a.health.warn !== b.health.warn) return a.health.warn ? -1 : 1;
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return 0;
  });
  const breakdownLines: string[] = [];
  if (entries.length > 1) {
    breakdownLines.push(t("Files in this multi-file diff:"));
    for (const item of ordered.slice(0, MAX_TOOLTIP_MULTI_DIFF_FILES)) {
      const marker = item.health.warn ? "!" : "•";
      breakdownLines.push(
        `${marker} ${comparisonDisplayName(item.comparison)}: ${comparisonLabel(item.comparison)}${item.health.suffix}`,
      );
    }
    if (ordered.length > MAX_TOOLTIP_MULTI_DIFF_FILES) {
      breakdownLines.push(t("...and {0} more", ordered.length - MAX_TOOLTIP_MULTI_DIFF_FILES));
    }
  }
  return { otherAttentionCount, distinctEncodingCount, summarySuffix, breakdownLines };
}

export function showComparisonStatus(status: vscode.StatusBarItem, comparison: ActiveComparison): void {
  const health = evaluateComparisonHealth(comparison);
  const multiDiffs = comparison.multiDiff ? activeMultiDiffComparisons() : [];
  const multiSummary =
    multiDiffs.length > 1 ? summarizeMultiDiff(comparison, multiDiffs) : undefined;
  const warn = health.warn || (multiSummary?.otherAttentionCount ?? 0) > 0;
  const activePrefix =
    multiSummary !== undefined ? `${comparisonDisplayName(comparison)} · ` : "";
  status.text = `${warn ? "$(warning)" : "$(symbol-text)"} ${activePrefix}${comparisonLabel(comparison)}${health.suffix}${multiSummary?.summarySuffix ?? ""}`;
  status.backgroundColor = warn
    ? new vscode.ThemeColor("statusBarItem.warningBackground")
    : undefined;
  const basisLine = comparisonBasisLine(health.ruleMatch, health.candidates, health.resolutions);
  const stateLine = health.hasIso2022JpSide
    ? t(
        "One side is ISO-2022-JP (JIS). Because VS Code cannot open it natively, click to convert and save the working file as UTF-8, etc.",
      )
    : health.candidates.length > 0
      ? t("Multiple encoding candidates match, so auto-reopen was skipped. Click to choose and reopen.")
      : health.ruleMatch && health.resolutions.some((res) => res.actualMismatch)
        ? t(
            "One side differs from the configured rule; displaying the detected encoding to prevent mojibake.",
          )
        : health.unconfirmedWorkingFile
          ? UNCONFIRMED_RULE_MESSAGE
          : health.ruleMismatch || health.targetMismatch
            ? t("One side differs from the expected encoding.")
            : health.sidesDiffer
              ? health.hasVirtualSide
                ? t(
                    "Virtual snapshot sides cannot change encoding due to VS Code limitations; only the working/Git side is aligned. Click to open the working file in a standard editor.",
                  )
                : t(
                    "Left and right sides use different encodings. Click to align unless inspecting an intentional conversion commit.",
                  )
              : t("Both sides match.");
  status.tooltip = [
    comparison.multiDiff
      ? t("Shows the encodings currently used to read the active file in the multi-file diff.")
      : t("Shows the encodings currently used to read both sides of the Git comparison."),
    basisLine,
    stateLine,
    ...(multiSummary?.breakdownLines ?? []),
    t(
      "Click to reopen, register an encoding rule, or open the working file in a standard editor. Reopening changes display only and never modifies files.",
    ),
  ].join("\n");
  status.show();
}

export function showGitStatus(status: vscode.StatusBarItem, document: vscode.TextDocument): void {
  const fileUri = fileUriForResource(document.uri);
  if (fileUri.scheme !== "file") {
    status.hide();
    return;
  }
  const res = currentSideResolution(document.uri);
  const match = resolveRule(document.uri);
  const actual = encodingInfo(document.encoding).label;
  const candidates = uniqueCandidates([res]);
  if (res.encoding?.toLowerCase() === ISO2022JP_ENCODING) {
    const jisLabel = encodingInfo(ISO2022JP_ENCODING).label;
    status.text = `$(warning) ${t("Git: {0} / Detected: {1} (unsupported by VS Code)", actual, jisLabel)}`;
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    status.tooltip = [
      t("Saved bytes in the Git view are {0}, which VS Code cannot open natively.", jisLabel),
      t("Convert and save the working file as UTF-8, etc., or click to inspect settings."),
    ].join("\n");
    status.show();
    return;
  }
  if (match) {
    const expected = encodingInfo(match.rule.encoding);
    const matches = isDocumentEncodingMatch(document, match);
    status.text = matches
      ? `$(symbol-text) ${t("Git: {0}", expected.label)}`
      : `$(warning) ${t("Git: {0} → {1}", actual, expected.label)}`;
    status.backgroundColor = matches
      ? undefined
      : new vscode.ThemeColor("statusBarItem.warningBackground");
    status.tooltip = [
      res.actualMismatch
        ? t(
            "Saved bytes in the Git view differ from the configured rule ({0}); displaying as {1} to prevent mojibake.",
            expected.label,
            actual,
          )
        : matches
          ? t("Git view matches encoding rule: {0}", match.rule.pattern)
          : t("Git view encoding differs from rule. Click to inspect: {0}", match.rule.pattern),
      t("Click to reopen with another encoding (no save) or manage encoding rules."),
    ].join("\n");
    status.show();
    return;
  }
  if (candidates.length > 0) {
    const candidateLabels = candidates.map((id) => encodingInfo(id).label).join(" / ");
    status.text = `$(warning) ${t("Git: {0} (candidates)", actual)}`;
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    status.tooltip = [
      t("Multiple encoding candidates ({0}) match, so auto-reopen was skipped.", candidateLabels),
      t("Click to reopen from candidates (no save) or set a file/folder encoding rule."),
    ].join("\n");
    status.show();
    return;
  }
  status.text = `$(symbol-text) ${t("Git: {0}", actual)}`;
  status.backgroundColor = undefined;
  status.tooltip = [
    singleGitBasisLine(res),
    t("Click to reopen with another encoding (no save) or set a file/folder encoding rule."),
  ].join("\n");
  status.show();
}

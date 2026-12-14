import * as vscode from "vscode";
import { t } from "./l10n.js";
import { ISO2022JP_ENCODING, encodingInfo } from "./rules.js";
import { resolveRule, fileUriForResource } from "./workspaceRules.js";
import {
  autoDetectedUris,
  effectiveDefaultFilesEncoding,
  effectiveStatusBarVisibility,
  guessedUris,
  isDocumentEncodingMatch,
  isManualEncodingOverride,
  sameEncoding,
} from "./editorEncodingState.js";
import { activeComparison } from "./editorEncodingComparisonViews.js";
import { currentFileInspection } from "./editorEncodingDetection.js";
import { showComparisonStatus, showGitStatus } from "./editorEncodingComparisonStatus.js";

/** Builds a warning diagnostic for workspace files whose open encoding or saved bytes mismatch. */
export function diagnosticFor(document: vscode.TextDocument): vscode.Diagnostic | undefined {
  if (document.isClosed || document.uri.scheme === "git") return undefined;
  if (document.uri.scheme === "file" && !vscode.workspace.getWorkspaceFolder?.(document.uri)) {
    return undefined;
  }
  const match = resolveRule(document.uri);
  const actual = encodingInfo(document.encoding).label;
  let message: string | undefined;
  if (match && !isDocumentEncodingMatch(document, match)) {
    const expected = encodingInfo(match.rule.encoding).label;
    const inspection = currentFileInspection(document);
    if (inspection?.ruleConfirmed === false && inspection.status !== "ok") {
      if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
        message = t(
          "Current encoding ({0}) and configured rule ({1}) differ from saved bytes. Detected: {2}",
          actual,
          expected,
          encodingInfo(inspection.detectedEncoding).label,
        );
      } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
        const list = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
        message = t(
          "Current encoding ({0}) and configured rule ({1}) differ from saved bytes. Candidates: {2}",
          actual,
          expected,
          list,
        );
      } else {
        message = t(
          "Saved bytes could not be decoded without loss using either the current encoding ({0}) or the configured rule ({1}).",
          actual,
          expected,
        );
      }
    } else if (
      inspection?.ruleConfirmed === false &&
      inspection.status === "ok" &&
      inspection.detectedEncoding &&
      !sameEncoding(inspection.detectedEncoding, match.rule.encoding)
    ) {
      message = t(
        "Saved bytes differ from configured rule ({0}). Detected: {1}",
        expected,
        encodingInfo(inspection.detectedEncoding).label,
      );
    } else {
      message = t(
        "Encoding differs from configured rule. Current: {0} / Expected: {1}",
        actual,
        expected,
      );
    }
  } else {
    const inspection = currentFileInspection(document);
    if (!inspection || inspection.status === "ok") return undefined;
    if (match) {
      const expected = encodingInfo(match.rule.encoding).label;
      if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
        message = t(
          "Saved bytes differ from configured rule ({0}). Detected: {1}",
          expected,
          encodingInfo(inspection.detectedEncoding).label,
        );
      } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
        const list = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
        message = t(
          "Saved bytes differ from configured rule ({0}). Candidates: {1}",
          expected,
          list,
        );
      } else {
        message = t(
          "Saved bytes could not be decoded without loss using the configured rule ({0}).",
          expected,
        );
      }
    } else if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
      message = t(
        "Current encoding ({0}) differs from saved bytes. Detected: {1}",
        actual,
        encodingInfo(inspection.detectedEncoding).label,
      );
    } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
      const list = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
      message = t("Current encoding ({0}) differs from saved bytes. Candidates: {1}", actual, list);
    } else {
      message = t(
        "Saved bytes could not be decoded without loss using the current encoding ({0}).",
        actual,
      );
    }
  }
  if (
    typeof vscode.Diagnostic !== "function" ||
    !vscode.DiagnosticSeverity ||
    typeof document.lineAt !== "function"
  ) {
    return undefined;
  }
  const range = document.lineAt(0).range;
  const diagnostic = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Warning);
  diagnostic.source = "Auto Encoding";
  diagnostic.code = "encoding-mismatch";
  return diagnostic;
}

/** Updates the Auto Encoding status bar item for the active document or comparison view. */
export function updateStatus(status: vscode.StatusBarItem, document: vscode.TextDocument): void {
  status.command = "autoEncoding.inspectActiveFile";
  const comparison = activeComparison();
  if (comparison) return showComparisonStatus(status, comparison);
  if (document.uri.scheme === "git") return showGitStatus(status, document);

  const match = resolveRule(document.uri);
  const inspection = currentFileInspection(document);
  if (!match) {
    const fileUri = fileUriForResource(document.uri);
    if (fileUri.scheme !== "file") {
      status.hide();
      return;
    }
    const actual = encodingInfo(document.encoding).label;
    if (inspection && inspection.status !== "ok") {
      if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
        const detectedLabel = encodingInfo(inspection.detectedEncoding).label;
        if (inspection.detectedEncoding.toLowerCase() === ISO2022JP_ENCODING) {
          status.text = `$(warning) ${t("Open: {0} / Detected: {1} (convertible)", actual, detectedLabel)}`;
          status.tooltip = [
            t("Saved bytes are {0}, which VS Code cannot open natively.", detectedLabel),
            t("Click to convert and save as UTF-8, Shift JIS, etc. with a local backup."),
          ].join("\n");
        } else {
          status.text = `$(warning) ${t("Open: {0} / Detected: {1} (no rule)", actual, detectedLabel)}`;
          status.tooltip = [
            t("Current encoding ({0}) may differ from saved bytes ({1}).", actual, detectedLabel),
            t("Click to reopen with the detected encoding (no save) or register a file/folder encoding rule."),
          ].join("\n");
        }
      } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
        const candidateLabels = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
        status.text = `$(warning) ${t("Open: {0} (candidates · no rule)", actual)}`;
        status.tooltip = [
          t(
            "Current encoding ({0}) does not match saved bytes; multiple candidates ({1}) are possible.",
            actual,
            candidateLabels,
          ),
          t("Click to reopen from candidates (no save) or register an encoding rule."),
        ].join("\n");
      } else {
        status.text = `$(warning) ${t("Open: {0} (decode loss · no rule)", actual)}`;
        status.tooltip = [
          t("Saved bytes could not be decoded without loss using the current encoding ({0}).", actual),
          t("Click to reopen with another encoding (no save) or register a file/folder encoding rule."),
        ].join("\n");
      }
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      status.show();
      return;
    }
    const defaultEncoding = effectiveDefaultFilesEncoding(document);
    const key = document.uri.toString();
    const isGuessed =
      inspection?.status === "ok" && (inspection.basis === "guessed" || guessedUris.has(key));
    if (isGuessed) {
      const candidateLabels = (inspection?.candidates ?? [])
        .map((id) => encodingInfo(id).label)
        .join(" / ");
      status.text = `$(symbol-text) ${actual}`;
      status.backgroundColor = undefined;
      status.tooltip = [
        t(
          "Displaying using the most likely encoding estimated from candidates ({0}) (no rule).",
          candidateLabels,
        ),
        t("Click to reopen from candidates (no save) or register an encoding rule."),
        t("Registered rules are also preserved in VS Code Git comparisons."),
      ].join("\n");
      status.show();
      return;
    }
    if (
      inspection?.status === "ok" &&
      inspection.basis === "detected" &&
      (!sameEncoding(document.encoding, defaultEncoding) || autoDetectedUris.has(key))
    ) {
      status.text = `$(symbol-text) ${actual}`;
      status.backgroundColor = undefined;
      status.tooltip = [
        t("Displaying using the encoding auto-detected from bytes (no rule)."),
        t(
          "Click to reopen with another encoding (no save), register a file/folder encoding rule, or inspect line endings.",
        ),
        t("Registered rules are also preserved in VS Code Git comparisons."),
      ].join("\n");
      status.show();
      return;
    }
    const isRelevantDefaultOverride =
      isManualEncodingOverride(document.uri) || !sameEncoding(document.encoding, defaultEncoding);
    const visibility = effectiveStatusBarVisibility(document.uri);
    if (!isRelevantDefaultOverride && visibility === "relevant") {
      status.backgroundColor = undefined;
      status.hide();
      return;
    }
    const defaultTooltip = [
      t("Current: {0}", actual),
      t("No encoding rule is configured for this file."),
      t(
        "Click to reopen with another encoding (no save), register a file/folder encoding rule, or inspect line endings.",
      ),
      t("Registered rules are also preserved in VS Code Git comparisons."),
    ].join("\n");
    if (!isRelevantDefaultOverride && visibility === "compact") {
      status.text = "$(symbol-text)";
      status.backgroundColor = undefined;
      status.tooltip = defaultTooltip;
      status.show();
      return;
    }
    status.text = `$(symbol-text) ${actual}`;
    status.backgroundColor = undefined;
    status.tooltip = defaultTooltip;
    status.show();
    return;
  }

  const actual = encodingInfo(document.encoding).label;
  const expected = encodingInfo(match.rule.encoding).label;
  const matches = isDocumentEncodingMatch(document, match);
  if (
    !matches &&
    inspection?.ruleConfirmed === false &&
    inspection.status === "ok" &&
    inspection.detectedEncoding &&
    sameEncoding(match.rule.encoding, "utf8bom") &&
    !sameEncoding(inspection.detectedEncoding, match.rule.encoding)
  ) {
    const detectedLabel = encodingInfo(inspection.detectedEncoding).label;
    status.text = `$(warning) ${t("Open: {0} / Rule: {1} (Actual: {2})", actual, expected, detectedLabel)}`;
    status.tooltip = [
      t("Open: {0}", actual),
      t("Rule: {0}", expected),
      t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
      t(
        "Saved bytes are {0}, differing from the configured rule. Click to convert and save or inspect the rule.",
        detectedLabel,
      ),
    ].join("\n");
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    status.show();
    return;
  }
  if (!matches && inspection?.ruleConfirmed === false && inspection.status !== "ok") {
    if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
      const detectedLabel = encodingInfo(inspection.detectedEncoding).label;
      const isIso2022Jp = inspection.detectedEncoding.toLowerCase() === ISO2022JP_ENCODING;
      status.text = `$(warning) ${t("Open: {0} / Rule: {1} (Actual: {2})", actual, expected, detectedLabel)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        isIso2022Jp
          ? t(
              "Saved bytes are {0}, which VS Code cannot open natively. Click to convert and save as UTF-8, etc.",
              detectedLabel,
            )
          : t("Saved bytes appear to be {0}. Click to reopen (no save) or inspect the rule.", detectedLabel),
      ].join("\n");
    } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
      const candidateLabels = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
      status.text = `$(warning) ${t("Open: {0} / Rule: {1} (candidates)", actual, expected)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        t(
          "Saved bytes match neither the current encoding nor the rule; candidates: {0}. Click to inspect and reopen.",
          candidateLabels,
        ),
      ].join("\n");
    } else {
      status.text = `$(warning) ${t("Open: {0} / Rule: {1} (decode loss)", actual, expected)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        t(
          "Saved bytes could not be decoded without loss in either the current encoding or the rule. Click to reopen or inspect.",
        ),
      ].join("\n");
    }
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    status.show();
    return;
  }
  if (matches && inspection && inspection.status !== "ok") {
    if (inspection.status === "detectedMismatch" && inspection.detectedEncoding) {
      const detectedLabel = encodingInfo(inspection.detectedEncoding).label;
      const isIso2022Jp = inspection.detectedEncoding.toLowerCase() === ISO2022JP_ENCODING;
      status.text = `$(warning) ${t("Rule: {0} (Actual: {1})", expected, detectedLabel)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        isIso2022Jp
          ? t(
              "Saved bytes are {0}, which VS Code cannot open natively. Click to convert and save as UTF-8, etc.",
              detectedLabel,
            )
          : t("Saved bytes appear to be {0}. Click to reopen (no save) or inspect the rule.", detectedLabel),
      ].join("\n");
    } else if (inspection.status === "candidateMismatch" && inspection.candidates?.length) {
      const candidateLabels = inspection.candidates.map((id) => encodingInfo(id).label).join(" / ");
      status.text = `$(warning) ${t("Rule: {0} (candidates)", expected)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        t(
          "Saved bytes do not match the configured rule; candidates: {0}. Click to inspect and reopen.",
          candidateLabels,
        ),
      ].join("\n");
    } else {
      status.text = `$(warning) ${t("Rule: {0} (decode loss)", expected)}`;
      status.tooltip = [
        t("Open: {0}", actual),
        t("Rule: {0}", expected),
        t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
        t(
          "Saved bytes could not be decoded without loss using the configured rule ({0}). Click to reopen or inspect.",
          expected,
        ),
      ].join("\n");
    }
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    status.show();
    return;
  }
  status.text = matches
    ? `$(symbol-text) ${expected}`
    : `$(warning) ${t("Open: {0} / Rule: {1}", actual, expected)}`;
  status.backgroundColor = matches
    ? undefined
    : new vscode.ThemeColor("statusBarItem.warningBackground");
  status.tooltip = [
    t("Open: {0}", actual),
    t("Rule: {0}", expected),
    t("Source: {0} / {1}", match.folder.name, match.rule.pattern),
    t("Click to inspect the rule or reopen with another encoding."),
  ].join("\n");
  status.show();
}

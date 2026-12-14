import * as vscode from "vscode";
import { t } from "./l10n.js";
import {
  extractNonAsciiPreview,
  rankDecodedCandidates,
  type RankedEncodingCandidate,
} from "./candidatePreview.js";
import {
  classifyTextLineEndings,
  classifyLineEndings,
  decodeIso2022JpStrict,
} from "./scanCore.js";
import { readStableResource, resourceStillMatchesRead } from "./stableResourceRead.js";
import {
  type ActiveComparison,
  type SideResolution,
  maxResourceBytes,
} from "./editorEncodingState.js";
import { decodeCandidates, readResourceBytes } from "./editorEncodingBytes.js";

async function decodeAndRankSideCandidates(
  uri: vscode.Uri,
  sideCandidates: readonly string[],
  previewPrefix?: string,
): Promise<readonly RankedEncodingCandidate[] | undefined> {
  if (sideCandidates.length === 0) return undefined;
  const read = await readResourceBytes(uri, maxResourceBytes(uri));
  if (!read) return undefined;
  const decoded = await decodeCandidates(read.bytes, sideCandidates);
  if (decoded.length === 0) return undefined;
  if (read.stillCurrent && !(await read.stillCurrent())) return undefined;
  return rankDecodedCandidates(decoded, { previewPrefix });
}

export async function buildCandidatePreviews(
  document: vscode.TextDocument,
  comparison: ActiveComparison | undefined,
  resolutions: readonly SideResolution[],
  candidates: readonly string[],
): Promise<
  | {
      readonly ordered: readonly string[];
      readonly byEncoding: ReadonlyMap<string, RankedEncodingCandidate>;
    }
  | undefined
> {
  if (candidates.length === 0 || typeof vscode.workspace.decode !== "function") {
    return undefined;
  }
  let primary: readonly RankedEncodingCandidate[] | undefined;
  let secondary: readonly RankedEncodingCandidate[] | undefined;

  if (comparison) {
    const rightCandidates =
      !resolutions[1]?.encoding || resolutions[1].basis === "guessed"
        ? (resolutions[1]?.candidates ?? [])
        : [];
    const leftCandidates =
      !resolutions[0]?.encoding || resolutions[0].basis === "guessed"
        ? (resolutions[0]?.candidates ?? [])
        : [];
    const rightRanked =
      rightCandidates.length > 0
        ? await decodeAndRankSideCandidates(comparison.modified, rightCandidates, t("Right"))
        : undefined;
    const rightHasNonAscii = rightRanked?.some((entry) => entry.nonAsciiCount > 0) ?? false;
    const rightSet = new Set(rightRanked?.map((entry) => entry.encoding) ?? []);
    const needsLeft =
      leftCandidates.length > 0 &&
      (!rightHasNonAscii || leftCandidates.some((candidate) => !rightSet.has(candidate)));
    const leftRanked = needsLeft
      ? await decodeAndRankSideCandidates(comparison.original, leftCandidates, t("Left"))
      : undefined;
    const leftHasNonAscii = leftRanked?.some((entry) => entry.nonAsciiCount > 0) ?? false;

    if (rightHasNonAscii) {
      primary = rightRanked;
      secondary = leftRanked;
    } else if (leftHasNonAscii) {
      primary = leftRanked;
      secondary = rightRanked;
    } else {
      primary = rightRanked ?? leftRanked;
      secondary = rightRanked ? leftRanked : undefined;
    }
  } else {
    primary = await decodeAndRankSideCandidates(document.uri, candidates);
  }

  if (!primary && !secondary) return undefined;

  const byEncoding = new Map<string, RankedEncodingCandidate>();
  const ordered: string[] = [];
  for (const entry of primary ?? []) {
    if (byEncoding.has(entry.encoding)) continue;
    byEncoding.set(entry.encoding, entry);
    ordered.push(entry.encoding);
  }
  for (const entry of secondary ?? []) {
    if (byEncoding.has(entry.encoding)) continue;
    byEncoding.set(entry.encoding, primary ? { ...entry, likely: false } : entry);
    ordered.push(entry.encoding);
  }
  for (const candidate of candidates) {
    if (!byEncoding.has(candidate)) {
      ordered.push(candidate);
    }
  }
  return { ordered, byEncoding };
}

export async function iso2022JpPreviewFor(uri: vscode.Uri): Promise<string | undefined> {
  const read = await readResourceBytes(uri, maxResourceBytes(uri));
  if (!read) return undefined;
  const decoded = decodeIso2022JpStrict(read.bytes);
  if (decoded === undefined) return undefined;
  if (read.stillCurrent && !(await read.stillCurrent())) return undefined;
  return extractNonAsciiPreview(decoded);
}

export async function describeDocumentLineEndings(document: vscode.TextDocument): Promise<string> {
  let endings;
  let source: string;
  if (document.isDirty) {
    endings = classifyTextLineEndings(document.getText());
    source = t("unsaved buffer");
  } else if (document.uri.scheme === "git") {
    const gitRead =
      typeof classifyLineEndings === "function"
        ? await readResourceBytes(document.uri, maxResourceBytes(document.uri))
        : undefined;
    if (gitRead) {
      endings = classifyLineEndings(gitRead.bytes, document.encoding);
      source = t("Git");
    } else {
      endings = classifyTextLineEndings(document.getText());
      source = t("current document");
    }
  } else if (document.uri.scheme !== "file") {
    endings = classifyTextLineEndings(document.getText());
    source = t("current document");
  } else {
    const version = document.version;
    const encoding = document.encoding;
    const changed = (): boolean =>
      document.isDirty || document.version !== version || document.encoding !== encoding;
    const maxSize = maxResourceBytes(document.uri);
    try {
      const read = await readStableResource(document.uri, maxSize, changed);
      if (!read || !(await resourceStillMatchesRead(document.uri, maxSize, read, changed))) {
        return t("EOL: Unchecked (file may be changing, unreadable, or over size limit)");
      }
      endings = classifyLineEndings(read.bytes, encoding);
      source = t("saved file");
    } catch {
      return t("EOL: Unchecked (could not read file safely)");
    }
  }
  const label =
    endings.kind === "none"
      ? t("No EOL")
      : endings.kind === "mixed"
        ? t("Mixed EOL: {0}", endings.styles.join(" / ").toUpperCase())
        : t("EOL: {0}", endings.kind.toUpperCase());
  return `${label} (${source})`;
}

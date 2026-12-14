import type * as vscode from "vscode";
import { type RuleMatch, resolveRule } from "./workspaceRules.js";
import { compatibleWithAscii, confirmsRule, inspectUriBytes } from "./editorEncodingBytes.js";
import {
  CACHE_TTL_MS,
  type ComparisonInput,
  type InspectedBytes,
  type SideResolution,
  resolvedSides,
  sameEncoding,
  setBounded,
  syncPreferredResolution,
} from "./editorEncodingState.js";

export function canAlignAsciiCounterpart(encoding: string, empty: boolean): boolean {
  const normalized = encoding.toLowerCase();
  return compatibleWithAscii(normalized, empty) || normalized === "utf8bom";
}

function resolveWorkingFileRule(
  match: RuleMatch,
  inspected: InspectedBytes | undefined,
): SideResolution {
  const encoding = match.rule.encoding;
  const classification = inspected?.classification;
  if (inspected && confirmsRule(inspected, encoding)) {
    return { encoding, basis: "rule", match };
  }
  if (classification?.kind === "mismatch" && classification.detectedEncoding) {
    return {
      encoding: classification.detectedEncoding,
      basis: "detected",
      match,
      actualMismatch: true,
    };
  }
  return { match, keepCurrentEncoding: true, candidates: classification?.candidates };
}

export async function classifySide(
  uri: vscode.Uri,
  counterpartUri?: vscode.Uri,
  options?: { requireBytes: boolean },
): Promise<SideResolution> {
  const directMatch = resolveRule(uri);
  const preferred = syncPreferredResolution(uri, counterpartUri);
  const inspected = await inspectUriBytes(uri, preferred?.encoding ?? "utf8");
  if (!inspected && options?.requireBytes) return {};
  if (uri.scheme === "file" && directMatch) return resolveWorkingFileRule(directMatch, inspected);
  if (!inspected) {
    return preferred
      ? { encoding: preferred.encoding, basis: preferred.basis, match: directMatch ?? preferred.match }
      : { match: directMatch };
  }
  const { classification, empty } = inspected;
  if (classification.kind === "skip") {
    return { match: directMatch ?? preferred?.match };
  }
  if (preferred) {
    const confirmed =
      classification.kind === "match" ||
      (classification.kind === "ascii" && compatibleWithAscii(preferred.encoding, empty)) ||
      (classification.kind === "ambiguous" &&
        classification.candidates?.includes(preferred.encoding) === true);
    if (confirmed) {
      return {
        encoding: preferred.encoding,
        basis: preferred.basis,
        match: directMatch ?? preferred.match,
        ...(preferred.basis === "guessed" && classification.kind === "ambiguous"
          ? { candidates: classification.candidates }
          : {}),
        ascii: classification.kind === "ascii",
        empty,
      };
    }
    if (classification.kind === "mismatch" && classification.detectedEncoding) {
      return {
        encoding: classification.detectedEncoding,
        basis: "detected",
        match: directMatch ?? preferred.match,
        actualMismatch: true,
      };
    }
    if (classification.kind === "ambiguous") {
      if ((!directMatch || uri.scheme === "git") && inspected.likelyEncoding) {
        return {
          encoding: inspected.likelyEncoding,
          basis: "guessed",
          candidates: classification.candidates,
          match: directMatch ?? preferred.match,
          actualMismatch: true,
        };
      }
      return {
        candidates: classification.candidates,
        match: directMatch ?? preferred.match,
        actualMismatch: true,
      };
    }
    return { encoding: preferred.encoding, basis: preferred.basis, match: directMatch ?? preferred.match };
  }
  if (classification.kind === "ascii") return { ascii: true, empty };
  if (
    (classification.kind === "match" || classification.kind === "mismatch") &&
    classification.detectedEncoding
  ) {
    return { encoding: classification.detectedEncoding, basis: "detected" };
  }
  if (classification.kind === "ambiguous") {
    if (inspected.likelyEncoding) {
      return {
        encoding: inspected.likelyEncoding,
        basis: "guessed",
        candidates: classification.candidates,
      };
    }
    return { candidates: classification.candidates };
  }
  return {};
}

function reconcileSideWithCounterpart(side: SideResolution, other: SideResolution): SideResolution {
  if (side.keepCurrentEncoding) return side;
  const otherEncoding = other.encoding;
  if (
    (!side.encoding || (side.basis === "guessed" && other.basis !== "guessed")) &&
    side.candidates?.length &&
    otherEncoding &&
    side.candidates.some((candidate) => sameEncoding(candidate, otherEncoding))
  ) {
    return {
      ...side,
      encoding: otherEncoding,
      basis: other.basis ?? "detected",
      candidates: other.basis === "guessed" ? side.candidates : undefined,
    };
  }
  if (
    !side.encoding &&
    side.ascii &&
    otherEncoding &&
    canAlignAsciiCounterpart(otherEncoding, side.empty === true)
  ) {
    return { ...side, encoding: otherEncoding, basis: other.basis ?? "detected" };
  }
  return side;
}

export async function resolveComparisonSides(
  comparison: ComparisonInput,
): Promise<[SideResolution, SideResolution]> {
  const [rawLeft, rawRight] = await Promise.all([
    classifySide(comparison.original, comparison.modified),
    classifySide(comparison.modified, comparison.original),
  ]);
  const left = reconcileSideWithCounterpart(rawLeft, rawRight);
  const right = reconcileSideWithCounterpart(rawRight, rawLeft);
  const now = Date.now();
  setBounded(resolvedSides, comparison.original.toString(), { resolution: left, updatedAt: now });
  setBounded(resolvedSides, comparison.modified.toString(), { resolution: right, updatedAt: now });
  return [left, right];
}

export async function resolveSingleSide(uri: vscode.Uri): Promise<SideResolution> {
  const resolution = await classifySide(uri);
  setBounded(resolvedSides, uri.toString(), { resolution, updatedAt: Date.now() });
  return resolution;
}

export function currentSideResolution(
  uri: vscode.Uri,
  counterpartUri?: vscode.Uri,
): SideResolution {
  const cached = resolvedSides.get(uri.toString());
  if (cached && Date.now() - cached.updatedAt <= CACHE_TTL_MS) {
    const directMatch = resolveRule(uri);
    if (
      (cached.resolution.match?.rule.encoding.toLowerCase() ?? undefined) ===
      (directMatch?.rule.encoding.toLowerCase() ?? undefined)
    ) {
      return cached.resolution;
    }
  }
  const preferred = syncPreferredResolution(uri, counterpartUri);
  return preferred
    ? { encoding: preferred.encoding, basis: preferred.basis, match: resolveRule(uri) ?? preferred.match }
    : { match: resolveRule(uri) };
}

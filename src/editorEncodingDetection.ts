import type * as vscode from "vscode";
import { isLegacyMultibyteEncoding, isReopenableEncoding } from "./rules.js";
import { type RuleMatch, resolveRule } from "./workspaceRules.js";
import { compatibleWithAscii, confirmsRule, inspectUriBytes } from "./editorEncodingBytes.js";
import { classifySide } from "./editorEncodingComparison.js";
import {
  type EncodingBasis,
  type FileEncodingInspection,
  type InspectedBytes,
  activeInspectionInvalidators,
  autoDetectedUris,
  effectiveDefaultFilesEncoding,
  inspectedFileDocuments,
  manualSides,
  sameEncoding,
  setBounded,
  storedOpenEncodingBasis,
} from "./editorEncodingState.js";

function storeFileInspection(key: string, inspection: FileEncodingInspection): FileEncodingInspection {
  setBounded(inspectedFileDocuments, key, inspection);
  return inspection;
}

function replacementCountIfMatched(
  inspected: InspectedBytes,
  encoding: string,
): { readonly has: boolean; readonly count: number } {
  if (inspected.classification.replacementCharacterEncoding?.toLowerCase() !== encoding.toLowerCase()) {
    return { has: false, count: 0 };
  }
  const count = inspected.replacementCharacterCount ?? 1;
  return { has: count > 0, count };
}

function acceptsOpenEncoding(inspected: InspectedBytes, encoding: string): boolean {
  const { classification, empty } = inspected;
  return (
    classification.kind === "match" ||
    (classification.kind === "ascii" && compatibleWithAscii(encoding, empty)) ||
    (classification.kind === "ambiguous" &&
      classification.candidates?.some((candidate) => candidate.toLowerCase() === encoding) === true)
  );
}

interface DocumentEvaluation {
  readonly document: vscode.TextDocument;
  readonly docEncoding: string;
  readonly key: string;
  readonly isInvalid: () => boolean;
  readonly preloadedUtf8?: InspectedBytes;
}

async function evaluateDocumentBytes(
  evaluation: DocumentEvaluation,
): Promise<Omit<FileEncodingInspection, "match" | "ruleConfirmed"> | undefined> {
  const { document, docEncoding, key, isInvalid, preloadedUtf8 } = evaluation;
  const isManual = manualSides.has(key);
  if (isManual && docEncoding !== "utf8") {
    const current = await inspectUriBytes(document.uri, docEncoding, isInvalid);
    if (isInvalid() || !current || current.classification.kind === "skip") return undefined;
    if (acceptsOpenEncoding(current, docEncoding)) {
      const replacement = replacementCountIfMatched(current, docEncoding);
      return {
        documentEncoding: docEncoding,
        status: "ok",
        detectedEncoding: current.classification.kind === "ascii" ? undefined : docEncoding,
        basis: "openFile",
        initialHadReplacementCharacter: replacement.has,
        initialReplacementCharacterCount: replacement.count,
      };
    }
  }

  const inspected = preloadedUtf8 ?? (await inspectUriBytes(document.uri, "utf8", isInvalid));
  if (isInvalid() || !inspected || inspected.classification.kind === "skip") {
    return undefined;
  }
  const { classification, empty } = inspected;

  if (classification.kind === "ascii") {
    if (compatibleWithAscii(docEncoding, empty)) {
      return {
        documentEncoding: docEncoding,
        status: "ok",
        ...(empty ? {} : { detectedEncoding: "utf8" }),
        initialHadReplacementCharacter: false,
        initialReplacementCharacterCount: 0,
      };
    }
    return {
      documentEncoding: docEncoding,
      status: "detectedMismatch",
      detectedEncoding: "utf8",
      initialHadReplacementCharacter: false,
      initialReplacementCharacterCount: 0,
    };
  }

  if (
    (classification.kind === "match" || classification.kind === "mismatch") &&
    classification.detectedEncoding
  ) {
    const detected = classification.detectedEncoding.toLowerCase();
    if (docEncoding === detected) {
      const replacement = replacementCountIfMatched(inspected, detected);
      const defaultEncoding = effectiveDefaultFilesEncoding(document);
      let basis: EncodingBasis | undefined;
      if (isManual) basis = "openFile";
      else if (
        autoDetectedUris.get(key)?.toLowerCase() === docEncoding ||
        !sameEncoding(docEncoding, defaultEncoding)
      ) {
        basis = "detected";
      }
      return {
        documentEncoding: docEncoding,
        status: "ok",
        detectedEncoding: detected,
        basis,
        initialHadReplacementCharacter: replacement.has,
        initialReplacementCharacterCount: replacement.count,
      };
    }
    if (detected === "utf8" && isLegacyMultibyteEncoding(docEncoding)) {
      const current = await inspectUriBytes(document.uri, docEncoding, isInvalid);
      if (isInvalid()) return undefined;
      if (
        current?.classification.kind === "ambiguous" &&
        current.classification.candidates?.some((c) => c.toLowerCase() === docEncoding)
      ) {
        const replacement = replacementCountIfMatched(current, docEncoding);
        return {
          documentEncoding: docEncoding,
          status: "ok",
          detectedEncoding: docEncoding,
          basis: !isManual && autoDetectedUris.get(key)?.toLowerCase() === docEncoding
            ? "detected"
            : "openFile",
          initialHadReplacementCharacter: replacement.has,
          initialReplacementCharacterCount: replacement.count,
        };
      }
    }
    return {
      documentEncoding: docEncoding,
      status: "detectedMismatch",
      detectedEncoding: detected,
      initialHadReplacementCharacter: false,
      initialReplacementCharacterCount: 0,
    };
  }

  if (classification.kind === "ambiguous" && classification.candidates?.length) {
    if (classification.candidates.some((candidate) => candidate.toLowerCase() === docEncoding)) {
      const replacement = replacementCountIfMatched(inspected, docEncoding);
      return {
        documentEncoding: docEncoding,
        status: "ok",
        detectedEncoding: docEncoding,
        candidates: classification.candidates,
        basis: storedOpenEncodingBasis(key, docEncoding),
        initialHadReplacementCharacter: replacement.has,
        initialReplacementCharacterCount: replacement.count,
      };
    }
    return {
      documentEncoding: docEncoding,
      status: "candidateMismatch",
      ...(inspected.likelyEncoding
        ? { detectedEncoding: inspected.likelyEncoding, basis: "guessed" as const }
        : {}),
      candidates: classification.candidates,
      initialHadReplacementCharacter: false,
      initialReplacementCharacterCount: 0,
    };
  }

  if (docEncoding !== "utf8") {
    const current = await inspectUriBytes(document.uri, docEncoding, isInvalid);
    if (isInvalid()) return undefined;
    if (
      current?.classification.kind === "match" ||
      (current?.classification.kind === "ambiguous" &&
        current.classification.candidates?.some((candidate) => candidate.toLowerCase() === docEncoding))
    ) {
      const replacement = replacementCountIfMatched(current, docEncoding);
      return {
        documentEncoding: docEncoding,
        status: "ok",
        detectedEncoding: docEncoding,
        basis: isManual ? "openFile" : "detected",
        initialHadReplacementCharacter: replacement.has,
        initialReplacementCharacterCount: replacement.count,
      };
    }
  }

  return {
    documentEncoding: docEncoding,
    status: "decodeLoss",
    initialHadReplacementCharacter: false,
    initialReplacementCharacterCount: 0,
  };
}

/**
 * Inspects the saved bytes of a local file against the active editor encoding and rule.
 * Returns any preserved session state while dirty without touching disk.
 */
export async function inspectFileDocument(
  document: vscode.TextDocument,
): Promise<FileEncodingInspection | undefined> {
  if (document.isClosed || document.uri.scheme !== "file") {
    return undefined;
  }
  const key = document.uri.toString();
  if (document.isDirty) {
    return inspectedFileDocuments.get(key);
  }
  const docEncoding = document.encoding.toLowerCase();
  const match = resolveRule(document.uri);
  const expectedRuleEncoding = match?.rule.encoding.toLowerCase();
  let invalidated = false;
  const markInvalid = (): void => {
    invalidated = true;
  };
  let invalidators = activeInspectionInvalidators.get(key);
  if (!invalidators) {
    invalidators = new Set();
    activeInspectionInvalidators.set(key, invalidators);
  }
  invalidators.add(markInvalid);
  const isInvalid = (): boolean =>
    invalidated ||
    document.isClosed ||
    document.encoding.toLowerCase() !== docEncoding ||
    resolveRule(document.uri)?.rule.encoding.toLowerCase() !== expectedRuleEncoding;

  async function inspectWithoutConfirmedRule(preloadedUtf8?: InspectedBytes) {
    const evaluated = await evaluateDocumentBytes({
      document, docEncoding, key, isInvalid, preloadedUtf8,
    });
    if (isInvalid()) return inspectedFileDocuments.get(key);
    if (!evaluated) {
      inspectedFileDocuments.delete(key);
      return undefined;
    }
    const result = match && expectedRuleEncoding
      ? { ...evaluated, match, ruleConfirmed: false }
      : evaluated;
    return storeFileInspection(key, result);
  }

  try {
    if (!match || !expectedRuleEncoding) return await inspectWithoutConfirmedRule();

    const inspected = await inspectUriBytes(document.uri, expectedRuleEncoding, isInvalid);
    if (isInvalid()) {
      return inspectedFileDocuments.get(key);
    }
    if (!inspected || inspected.classification.kind === "skip") {
      inspectedFileDocuments.delete(key);
      return undefined;
    }
    const { classification, empty } = inspected;

    const ambiguousIncludesRule =
      classification.kind === "ambiguous" &&
      classification.candidates?.some((c) => c.toLowerCase() === expectedRuleEncoding) === true;
    if (
      confirmsRule(inspected, expectedRuleEncoding) ||
      (docEncoding === expectedRuleEncoding && ambiguousIncludesRule)
    ) {
      if (docEncoding === expectedRuleEncoding) {
        const replacement = replacementCountIfMatched(inspected, expectedRuleEncoding);
        return storeFileInspection(key, {
          documentEncoding: docEncoding,
          match,
          ruleConfirmed: true,
          status: "ok",
          basis: "rule",
          initialHadReplacementCharacter: replacement.has,
          initialReplacementCharacterCount: replacement.count,
        });
      }
      let docCompatible =
        (classification.kind === "ascii" && compatibleWithAscii(docEncoding, empty)) ||
        (classification.kind === "ambiguous" &&
          classification.candidates?.some((c) => c.toLowerCase() === docEncoding) === true);
      if (!docCompatible && manualSides.has(key) && docEncoding !== "utf8") {
        const current = await inspectUriBytes(document.uri, docEncoding, isInvalid);
        if (isInvalid()) return inspectedFileDocuments.get(key);
        docCompatible = current !== undefined && acceptsOpenEncoding(current, docEncoding);
      }
      if (docCompatible) {
        return storeFileInspection(key, {
          documentEncoding: docEncoding,
          match,
          ruleConfirmed: true,
          status: "ok",
          basis: manualSides.has(key) ? "openFile" : "rule",
          initialHadReplacementCharacter: false,
          initialReplacementCharacterCount: 0,
        });
      }
      return storeFileInspection(key, {
        documentEncoding: docEncoding,
        match,
        ruleConfirmed: true,
        status: "detectedMismatch",
        detectedEncoding: expectedRuleEncoding,
        initialHadReplacementCharacter: false,
        initialReplacementCharacterCount: 0,
      });
    }

    if (docEncoding !== expectedRuleEncoding) {
      const preloadedUtf8 = expectedRuleEncoding === "utf8" ? inspected : undefined;
      return await inspectWithoutConfirmedRule(preloadedUtf8);
    }

    if (classification.kind === "mismatch" && classification.detectedEncoding) {
      return storeFileInspection(key, {
        documentEncoding: docEncoding,
        match,
        ruleConfirmed: false,
        status: "detectedMismatch",
        detectedEncoding: classification.detectedEncoding,
        initialHadReplacementCharacter: false,
        initialReplacementCharacterCount: 0,
      });
    }
    if (classification.kind === "ambiguous" && classification.candidates?.length) {
      return storeFileInspection(key, {
        documentEncoding: docEncoding,
        match,
        ruleConfirmed: false,
        status: "candidateMismatch",
        candidates: classification.candidates,
        initialHadReplacementCharacter: false,
        initialReplacementCharacterCount: 0,
      });
    }
    return storeFileInspection(key, {
      documentEncoding: docEncoding,
      match,
      ruleConfirmed: false,
      status: "decodeLoss",
      initialHadReplacementCharacter: false,
      initialReplacementCharacterCount: 0,
    });
  } finally {
    invalidators.delete(markInvalid);
    if (invalidators.size === 0) activeInspectionInvalidators.delete(key);
  }
}

export function currentFileInspection(
  document: vscode.TextDocument,
): FileEncodingInspection | undefined {
  if (document.uri.scheme !== "file") return undefined;
  const key = document.uri.toString();
  const cached = inspectedFileDocuments.get(key);
  if (!cached) return undefined;
  const docEncoding = document.encoding.toLowerCase();
  const currentRule = resolveRule(document.uri)?.rule.encoding.toLowerCase();
  const cachedRule = cached.match?.rule.encoding.toLowerCase();
  if (currentRule !== cachedRule && !document.isDirty) {
    return undefined;
  }
  if (cached.documentEncoding === docEncoding) {
    return cached;
  }
  if (
    cached.status !== "ok" &&
    (cached.detectedEncoding?.toLowerCase() === docEncoding ||
      cached.candidates?.some((candidate) => candidate.toLowerCase() === docEncoding))
  ) {
    return {
      ...cached,
      documentEncoding: docEncoding,
      ruleConfirmed: currentRule
        ? currentRule === docEncoding || cached.ruleConfirmed === true
        : undefined,
      status: "ok",
      basis: currentRule ? undefined : storedOpenEncodingBasis(key, docEncoding, "detected"),
      initialHadReplacementCharacter: false,
      initialReplacementCharacterCount: 0,
    };
  }
  return document.isDirty ? cached : undefined;
}

export async function canReopenWithRule(
  document: vscode.TextDocument,
  match: RuleMatch,
): Promise<boolean> {
  if (document.isDirty || document.isClosed || document.uri.scheme !== "file") return false;
  const version = document.version;
  const resolution = await classifySide(document.uri);
  return (
    document.version === version &&
    !document.isDirty &&
    !document.isClosed &&
    resolution.basis === "rule" &&
    sameEncoding(resolution.encoding, match.rule.encoding) &&
    sameEncoding(resolveRule(document.uri)?.rule.encoding, match.rule.encoding)
  );
}

export async function canReopenWithDetectedEncoding(
  document: vscode.TextDocument,
  expectedEncoding: string,
): Promise<boolean> {
  if (
    document.isDirty ||
    document.isClosed ||
    document.uri.scheme !== "file" ||
    !isReopenableEncoding(expectedEncoding)
  ) {
    return false;
  }
  const version = document.version;
  const inspection = await inspectFileDocument(document);
  const eligibleMismatch =
    inspection?.status === "detectedMismatch" ||
    (inspection?.status === "candidateMismatch" && inspection.basis === "guessed");
  return (
    document.version === version &&
    !document.isDirty &&
    !document.isClosed &&
    !resolveRule(document.uri) &&
    eligibleMismatch &&
    sameEncoding(inspection?.detectedEncoding, expectedEncoding)
  );
}

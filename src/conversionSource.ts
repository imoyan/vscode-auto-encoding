import * as vscode from "vscode";
import { bytesEqual, looksLikeBinary } from "./conversionCore.js";
import { createWorkspaceCodec } from "./conversionResources.js";
import { isLegacyMultibyteEncoding } from "./rules.js";
import { isAsciiCompatibleEncoding, type EncodingClassification } from "./scanCore.js";

export const vscodeCodec = createWorkspaceCodec();

export function findOpenDocumentEncoding(
  uri: vscode.Uri,
  writeUri: vscode.Uri,
): string | undefined {
  const keys = new Set([uri.toString(), writeUri.toString()]);
  return vscode.workspace.textDocuments
    .find((document) => !document.isClosed && keys.has(document.uri.toString()))
    ?.encoding?.toLowerCase();
}

export async function isLosslessRoundTrip(
  bytes: Uint8Array,
  encoding: string,
  isCancellationRequested: () => boolean,
): Promise<{ readonly valid: boolean; readonly text?: string }> {
  if (isCancellationRequested()) return { valid: false };
  try {
    const text = await vscodeCodec.decode(bytes, encoding);
    if (isCancellationRequested()) return { valid: false };
    if (looksLikeBinary(text)) return { valid: false };
    const encoded = await vscodeCodec.encode(text, encoding);
    if (isCancellationRequested()) return { valid: false };
    if (bytesEqual(bytes, encoded)) {
      return { valid: true, text };
    }
    if (encoding === "shiftjis" && !text.includes("\uFFFD")) {
      try {
        if (new TextDecoder("shift_jis", { fatal: true }).decode(bytes) === text) {
          return { valid: true, text };
        }
      } catch {
      }
    }
    return { valid: false };
  } catch {
    return { valid: false };
  }
}

export async function resolveAutoSourceEncoding(
  bytes: Uint8Array,
  classification: EncodingClassification,
  options: {
    readonly convertingEncoding: boolean;
    readonly fileRuleEncoding?: string;
    readonly openDocEncoding?: string;
    readonly manualOverride: boolean;
    readonly allowRuleDisambiguation: boolean;
    readonly isCancellationRequested: () => boolean;
  },
): Promise<
  | { readonly kind: "resolved"; readonly encoding: string }
  | { readonly kind: "binary" }
  | { readonly kind: "ambiguous" }
> {
  if (classification.kind === "skip") {
    return { kind: "binary" };
  }
  const ruleEncoding = options.fileRuleEncoding?.toLowerCase();
  const openEncoding = options.openDocEncoding?.toLowerCase();
  if (classification.kind === "ascii") {
    if (!options.convertingEncoding && ruleEncoding && isAsciiCompatibleEncoding(ruleEncoding)) {
      return { kind: "resolved", encoding: ruleEncoding };
    }
    if (openEncoding && isAsciiCompatibleEncoding(openEncoding)) {
      return { kind: "resolved", encoding: openEncoding };
    }
    return { kind: "resolved", encoding: "utf8" };
  }
  if (
    (classification.kind === "match" || classification.kind === "mismatch") &&
    classification.detectedEncoding
  ) {
    const detected = classification.detectedEncoding.toLowerCase();
    if (isLegacyMultibyteEncoding(detected)) {
      const western =
        options.manualOverride && (openEncoding === "windows1252" || openEncoding === "iso88591")
          ? openEncoding
          : ruleEncoding === "windows1252" || ruleEncoding === "iso88591"
            ? ruleEncoding
            : undefined;
      if (
        western &&
        (await isLosslessRoundTrip(bytes, western, options.isCancellationRequested)).valid
      ) {
        if (options.allowRuleDisambiguation && !options.convertingEncoding && ruleEncoding) {
          const ruleRoundTrip = await isLosslessRoundTrip(
            bytes,
            ruleEncoding,
            options.isCancellationRequested,
          );
          if (ruleRoundTrip.valid) {
            return { kind: "resolved", encoding: ruleEncoding };
          }
        }
        return { kind: "ambiguous" };
      }
    }
    return { kind: "resolved", encoding: detected };
  }
  if (options.allowRuleDisambiguation && !options.convertingEncoding && ruleEncoding) {
    const ruleRoundTrip = await isLosslessRoundTrip(
      bytes,
      ruleEncoding,
      options.isCancellationRequested,
    );
    if (ruleRoundTrip.valid) {
      return { kind: "resolved", encoding: ruleEncoding };
    }
  }
  return { kind: "ambiguous" };
}

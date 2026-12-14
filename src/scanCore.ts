import { type EncodingCodec, looksLikeBinary } from "./conversionCore.js";
import { ISO2022JP_ENCODING } from "./rules.js";
import {
  type EncodingClassification,
  type ProbeResult,
  classifiedEncoding,
  throwIfClassificationCancelled,
  classifySingleByteWestern,
  classifyBomlessUtf16,
  probeEncoding,
} from "./encodingProbe.js";

export {
  type EncodingClassification,
  type EncodingClassificationKind,
  EncodingClassificationCancelledError,
} from "./encodingProbe.js";

export interface EncodingClassificationOptions {
  readonly alternativeEncodings?: readonly string[];
  readonly isCancellationRequested?: () => boolean;
  readonly allowNonCanonicalShiftJis?: boolean;
}

export type LineEndingKind = "lf" | "crlf" | "cr" | "mixed" | "none";
export type LineEndingStyle = Exclude<LineEndingKind, "mixed" | "none">;

export interface LineEndingClassification {
  readonly kind: LineEndingKind;
  readonly styles: readonly LineEndingStyle[];
}

export interface LineEndingSnapshot {
  readonly kind: LineEndingKind;
  readonly styles?: readonly LineEndingStyle[];
}

export interface LineEndingChange {
  readonly from: LineEndingKind;
  readonly to: LineEndingKind;
  readonly fromStyles?: readonly LineEndingStyle[];
  readonly toStyles: readonly LineEndingStyle[];
}

const ASCII_COMPATIBLE_ENCODINGS = new Set([
  "utf8",
  "shiftjis",
  "eucjp",
  "gb18030",
  "big5hkscs",
  "euckr",
  "windows1252",
  "iso88591",
]);

export function isAsciiCompatibleEncoding(encoding: string): boolean {
  return ASCII_COMPATIBLE_ENCODINGS.has(encoding.toLowerCase());
}

const FALLBACK_CANDIDATES = ["shiftjis", "eucjp", "utf16le", "utf16be"] as const;

/** Decodes bytes containing ISO-2022-JP designation escape sequences with strict validation. */
export function decodeIso2022JpStrict(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4 || !hasIso2022JpEscapeSequence(bytes)) {
    return undefined;
  }
  for (const byte of bytes) {
    if (byte === 0 || byte >= 0x80) {
      return undefined;
    }
  }
  try {
    const text = new TextDecoder("iso-2022-jp", { fatal: true }).decode(bytes);
    if (text.includes("\uFFFD") || looksLikeBinary(text)) {
      return undefined;
    }
    return text;
  } catch {
    return undefined;
  }
}

/** Returns whether bytes represent valid ISO-2022-JP (JIS) text. */
export function isIso2022JpBytes(bytes: Uint8Array): boolean {
  return decodeIso2022JpStrict(bytes) !== undefined;
}

function hasIso2022JpEscapeSequence(bytes: Uint8Array): boolean {
  for (let index = 0; index < bytes.length - 2; index += 1) {
    if (bytes[index] !== 0x1b) continue;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    if (second === 0x24 && (third === 0x42 || third === 0x40)) {
      return true;
    }
    if (second === 0x28 && third === 0x49) {
      return true;
    }
    if (second === 0x24 && third === 0x28 && bytes[index + 3] === 0x44) {
      return true;
    }
  }
  return false;
}

export async function classifyEncoding(
  bytes: Uint8Array,
  expectedEncoding: string,
  codec: EncodingCodec,
  options: EncodingClassificationOptions = {},
): Promise<EncodingClassification> {
  const utf16Signal = detectBom(bytes) ?? detectLikelyUtf16(bytes);
  const hasEvidence = (encoding: string): boolean => !isUtf16Encoding(encoding) || encoding === utf16Signal;
  const explicitAlternatives = options.alternativeEncodings;
  const hasExplicitAlternatives = explicitAlternatives !== undefined;
  const allowSecondaryFallbacks = !hasExplicitAlternatives || explicitAlternatives.length > 0;
  const alternativeEncodings = (explicitAlternatives ?? FALLBACK_CANDIDATES).filter(hasEvidence);
  const isCancellationRequested = options.isCancellationRequested ?? (() => false);
  const probe = (content: Uint8Array, encoding: string): Promise<ProbeResult> =>
    probeEncoding(content, encoding, codec, isCancellationRequested, options.allowNonCanonicalShiftJis === true);
  throwIfClassificationCancelled(isCancellationRequested);
  const bomEncoding = detectBom(bytes);
  if (bomEncoding) {
    const bomLength = bomEncoding === "utf8bom" ? 3 : 2;
    const contentEncoding = bomEncoding === "utf8bom" ? "utf8" : bomEncoding;
    const bomProbe = await probe(bytes.subarray(bomLength), contentEncoding);
    if (bomProbe.kind === "binary") {
      return { kind: "skip" };
    }
    if (bomProbe.kind === "valid") {
      return classifiedEncoding(bomEncoding, expectedEncoding, bomProbe);
    }
  }

  if (bytes.length === 0) {
    return { kind: "ascii" };
  }

  if (isIso2022JpBytes(bytes)) {
    return classifiedEncoding(ISO2022JP_ENCODING, expectedEncoding, { kind: "valid" });
  }

  if (isAscii(bytes) && !isUtf16Encoding(expectedEncoding)) {
    if (looksLikeBinary(new TextDecoder("ascii").decode(bytes.subarray(0, 8192)))) return { kind: "skip" };
    return ASCII_COMPATIBLE_ENCODINGS.has(expectedEncoding)
      ? { kind: "ascii" }
      : { kind: "mismatch", detectedEncoding: "utf8" };
  }

  const likelyUtf16 = detectLikelyUtf16(bytes);
  if (likelyUtf16) {
    const utf16Probe = await probe(bytes, likelyUtf16);
    if (utf16Probe.kind === "binary") {
      return { kind: "skip" };
    }
    if (utf16Probe.kind === "valid") {
      return classifiedEncoding(likelyUtf16, expectedEncoding, utf16Probe);
    }
  }

  const utf8Probe = await probe(bytes, "utf8");
  const expectedProbe =
    expectedEncoding === "utf8"
      ? utf8Probe
      : await probe(bytes, expectedEncoding);

  if (utf8Probe.kind === "valid") {
    if (expectedEncoding === "utf8") {
      return classifiedEncoding("utf8", expectedEncoding, utf8Probe);
    }
    if (expectedProbe.kind === "valid") {
      return {
        kind: "ambiguous",
        candidates: unique(["utf8", expectedEncoding]),
        ...(utf8Probe.hasReplacementCharacter ? { replacementCharacterEncoding: "utf8" }
          : expectedProbe.hasReplacementCharacter ? { replacementCharacterEncoding: expectedEncoding } : {}),
      };
    }
    return classifiedEncoding("utf8", expectedEncoding, utf8Probe);
  }

  const candidates = new Map<string, ProbeResult>();
  const alternatives = hasExplicitAlternatives
    ? alternativeEncodings
    : expectedProbe.kind === "valid"
      ? alternativeEncodings
      : [...alternativeEncodings, ...FALLBACK_CANDIDATES.filter(hasEvidence)];
  if (expectedProbe.kind === "valid") candidates.set(expectedEncoding, expectedProbe);
  for (const encoding of unique(alternatives)) {
    if (encoding === expectedEncoding || encoding === "utf8") continue;
    const result = await probe(bytes, encoding);
    if (result.kind === "valid") candidates.set(encoding, result);
  }
  if (candidates.size === 1) {
    const onlyCandidate = candidates.entries().next().value;
    if (onlyCandidate) {
      const [encoding, result] = onlyCandidate;
      return classifiedEncoding(encoding, expectedEncoding, result);
    }
  }
  if (candidates.size > 1) {
    const replacementCharacterEncoding = [...candidates].find(([, result]) => result.hasReplacementCharacter)?.[0];
    return {
      kind: "ambiguous",
      candidates: [...candidates.keys()],
      ...(replacementCharacterEncoding ? { replacementCharacterEncoding } : {}),
    };
  }

  if (allowSecondaryFallbacks) {
    const bomlessUtf16 = await classifyBomlessUtf16(bytes, expectedEncoding, probe, isCancellationRequested);
    if (bomlessUtf16) {
      return bomlessUtf16;
    }
    const western = await classifySingleByteWestern(bytes, expectedEncoding, probe, isCancellationRequested);
    if (western) {
      return western;
    }
  }

  if (expectedProbe.kind === "binary") {
    return { kind: "skip" };
  }
  return {
    kind: "ambiguous",
    candidates: undefined,
  };
}

export function classifyLineEndings(
  bytes: Uint8Array,
  encodingHint?: string,
): LineEndingClassification {
  const bomEncoding = detectBom(bytes);
  const utf16Encoding =
    bomEncoding === "utf16le" || bomEncoding === "utf16be"
      ? bomEncoding
      : encodingHint === "utf16le" || encodingHint === "utf16be"
        ? encodingHint
        : detectLikelyUtf16(bytes);
  const units = utf16Encoding ? utf16CodeUnits(bytes, utf16Encoding) : bytes;
  return classifyLineEndingUnits(units);
}

export function classifyTextLineEndings(text: string): LineEndingClassification {
  return classifyLineEndingUnits(text);
}

function classifyLineEndingUnits(units: ArrayLike<number> | string): LineEndingClassification {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let index = 0; index < units.length; index += 1) {
    const current = typeof units === "string" ? units.charCodeAt(index) : units[index];
    const next = typeof units === "string" ? units.charCodeAt(index + 1) : units[index + 1];
    if (current === 0x0d && next === 0x0a) {
      crlf += 1;
      index += 1;
    } else if (current === 0x0d) {
      cr += 1;
    } else if (current === 0x0a) {
      lf += 1;
    }
  }
  const styles: Array<"lf" | "crlf" | "cr"> = [];
  if (lf > 0) {
    styles.push("lf");
  }
  if (crlf > 0) {
    styles.push("crlf");
  }
  if (cr > 0) {
    styles.push("cr");
  }
  const [onlyStyle] = styles;
  return {
    kind: styles.length === 0 ? "none" : styles.length === 1 && onlyStyle ? onlyStyle : "mixed",
    styles,
  };
}

export function classifyConsistentLineEndings(
  bytes: Uint8Array,
  classification: EncodingClassification,
  expectedEncoding: string,
): LineEndingClassification | undefined {
  if (classification.kind === "skip") return undefined;
  const encodings = classification.kind === "ambiguous"
    ? classification.candidates
    : [classification.detectedEncoding ?? expectedEncoding];
  if (!encodings || encodings.length === 0) {
    return undefined;
  }
  const candidates = unique(encodings).map((encoding) =>
    classifyLineEndings(bytes, encoding),
  );
  const first = candidates[0];
  return first && candidates.every((candidate) =>
    candidate.kind === first.kind &&
    candidate.styles.length === first.styles.length &&
    candidate.styles.every((style, index) => style === first.styles[index]),
  )
    ? first
    : undefined;
}

export async function isExpectedEncodingForLineEndings(
  bytes: Uint8Array,
  expectedEncoding: string,
  codec: EncodingCodec,
  isCancellationRequested: () => boolean = () => false,
): Promise<boolean> {
  const normalized = expectedEncoding.toLowerCase().replaceAll("-", "");
  if (normalized !== "utf16le" && normalized !== "utf16be") {
    return true;
  }
  const classification = await classifyEncoding(bytes, expectedEncoding, codec, {
    alternativeEncodings: [],
    isCancellationRequested,
  });
  return (
    classification.kind === "match" ||
    classification.kind === "ascii" ||
    (classification.kind === "ambiguous" &&
      classifyConsistentLineEndings(bytes, classification, expectedEncoding) !== undefined)
  );
}

export function detectLineEndingChange(
  previous: LineEndingSnapshot | undefined,
  current: LineEndingClassification,
): LineEndingChange | undefined {
  if (!previous) {
    return undefined;
  }
  const changed = previous.kind !== current.kind || (
    previous.styles !== undefined &&
    !sameLineEndingStyles(previous.styles, current.styles)
  );
  return changed
    ? {
      from: previous.kind,
      to: current.kind,
      fromStyles: previous.styles,
      toStyles: current.styles,
    }
    : undefined;
}

function sameLineEndingStyles(
  left: readonly LineEndingStyle[],
  right: readonly LineEndingStyle[],
): boolean {
  return left.length === right.length && left.every((style) => right.includes(style));
}

function detectBom(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return "utf8bom";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return "utf16le";
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return "utf16be";
  }
  return undefined;
}

function isAscii(bytes: Uint8Array): boolean {
  return bytes.every((byte) => byte > 0 && byte < 0x80);
}

function detectLikelyUtf16(bytes: Uint8Array): "utf16le" | "utf16be" | undefined {
  const pairCount = Math.floor(Math.min(bytes.length, 8192) / 2);
  if (pairCount < 2) {
    return undefined;
  }
  let evenZeros = 0;
  let oddZeros = 0;
  for (let index = 0; index < pairCount * 2; index += 2) {
    if (bytes[index] === 0) {
      evenZeros += 1;
    }
    if (bytes[index + 1] === 0) {
      oddZeros += 1;
    }
  }
  const evenRatio = evenZeros / pairCount;
  const oddRatio = oddZeros / pairCount;
  if (oddRatio >= 0.3 && evenRatio <= 0.1) {
    return "utf16le";
  }
  if (evenRatio >= 0.3 && oddRatio <= 0.1) {
    return "utf16be";
  }
  return undefined;
}

export function detectUtf16Signal(bytes: Uint8Array): "utf16le" | "utf16be" | undefined {
  const bom = detectBom(bytes);
  if (bom === "utf16le" || bom === "utf16be") {
    return bom;
  }
  return bom ? undefined : detectLikelyUtf16(bytes);
}

function isUtf16Encoding(encoding: string): boolean {
  const normalized = encoding.toLowerCase().replaceAll(/[-_]/g, "");
  return normalized === "utf16" || normalized === "utf16le" || normalized === "utf16be";
}

function utf16CodeUnits(
  bytes: Uint8Array,
  encoding: "utf16le" | "utf16be",
): Uint16Array {
  const offset = detectBom(bytes) === encoding ? 2 : 0;
  const length = Math.floor((bytes.length - offset) / 2);
  const units = new Uint16Array(length);
  for (let index = 0; index < length; index += 1) {
    const first = bytes[offset + index * 2] ?? 0;
    const second = bytes[offset + index * 2 + 1] ?? 0;
    units[index] = encoding === "utf16le" ? first | (second << 8) : (first << 8) | second;
  }
  return units;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

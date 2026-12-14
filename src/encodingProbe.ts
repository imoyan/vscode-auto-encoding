import { bytesEqual, type EncodingCodec, looksLikeBinary } from "./conversionCore.js";
import { scoreDecodedText } from "./decodedTextScore.js";

export type EncodingClassificationKind =
  | "match"
  | "mismatch"
  | "ambiguous"
  | "ascii"
  | "skip";

export interface EncodingClassification {
  readonly kind: EncodingClassificationKind;
  readonly detectedEncoding?: string;
  readonly candidates?: readonly string[];
  readonly replacementCharacterEncoding?: string;
}

export class EncodingClassificationCancelledError extends Error {
  public constructor() {
    super("Encoding classification cancelled");
    this.name = "EncodingClassificationCancelledError";
  }
}

export interface ProbeResult {
  readonly kind: "valid" | "invalid" | "binary";
  readonly hasReplacementCharacter?: true;
}

const WINDOWS1252_UNDEFINED_BYTES = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

export function classifiedEncoding(
  detectedEncoding: string,
  expectedEncoding: string,
  probe: ProbeResult,
): EncodingClassification {
  return {
    kind: detectedEncoding === expectedEncoding ? "match" : "mismatch",
    detectedEncoding,
    ...(probe.hasReplacementCharacter ? { replacementCharacterEncoding: detectedEncoding } : {}),
  };
}

export async function probeEncoding(
  bytes: Uint8Array,
  encoding: string,
  codec: EncodingCodec,
  isCancellationRequested: () => boolean,
  allowNonCanonicalShiftJis: boolean,
): Promise<ProbeResult> {
  throwIfClassificationCancelled(isCancellationRequested);
  let text: string;
  try {
    text = await codec.decode(bytes, encoding);
  } catch {
    throwIfClassificationCancelled(isCancellationRequested);
    return { kind: "invalid" };
  }
  throwIfClassificationCancelled(isCancellationRequested);
  if (looksLikeBinary(text)) {
    return { kind: "binary" };
  }
  let roundTrip: Uint8Array;
  try {
    roundTrip = await codec.encode(text, encoding);
  } catch {
    throwIfClassificationCancelled(isCancellationRequested);
    return { kind: "invalid" };
  }
  throwIfClassificationCancelled(isCancellationRequested);
  if (bytesEqual(bytes, roundTrip)) {
    return text.includes("\uFFFD") ? { kind: "valid", hasReplacementCharacter: true } : { kind: "valid" };
  }
  if (allowNonCanonicalShiftJis && encoding === "shiftjis") {
    try {
      if (new TextDecoder("shift_jis", { fatal: true }).decode(bytes) === text) {
        return { kind: "valid" };
      }
    } catch {}
  }
  return { kind: "invalid" };
}

export function throwIfClassificationCancelled(
  isCancellationRequested: () => boolean,
): void {
  if (isCancellationRequested()) {
    throw new EncodingClassificationCancelledError();
  }
}

interface BomlessUtf16Candidate {
  readonly encoding: "utf16le" | "utf16be";
  readonly probe: ProbeResult;
  readonly score: ReturnType<typeof scoreDecodedText>;
  readonly strongScriptCount: number;
  readonly whitespaceCount: number;
}

function inspectBomlessUtf16Text(text: string): {
  readonly valid: boolean;
  readonly strongScriptCount: number;
  readonly whitespaceCount: number;
} {
  let strongScriptCount = 0;
  let whitespaceCount = 0;
  const sampleLimit = Math.min(text.length, 4096);
  for (let i = 0; i < sampleLimit; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x20) {
      whitespaceCount += 1;
      i += step;
      continue;
    }
    const invalidControl =
      cp < 0x20 ||
      cp === 0x7f ||
      (cp >= 0x80 && cp <= 0x9f) ||
      cp === 0xfffd ||
      (cp >= 0xe000 && cp <= 0xf8ff) ||
      (cp >= 0xfff0 && cp <= 0xffff);
    if (invalidControl) {
      return { valid: false, strongScriptCount: 0, whitespaceCount: 0 };
    }
    const isCommonJapanesePunct =
      cp === 0x3000 || cp === 0x3001 || cp === 0x3002 || cp === 0x300c || cp === 0x300d;
    const isStrongScript =
      isCommonJapanesePunct ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xff01 && cp <= 0xff5e) ||
      (cp >= 0xac00 && cp <= 0xd7a3);
    if (isStrongScript) {
      strongScriptCount += 1;
    }
    i += step;
  }
  return { valid: true, strongScriptCount, whitespaceCount };
}

const BOMLESS_UTF16_PRESCREEN_BYTES = 8192;

function sliceBomlessUtf16Prefix(
  bytes: Uint8Array,
  encoding: "utf16le" | "utf16be",
): Uint8Array {
  let limit = Math.min(bytes.length, BOMLESS_UTF16_PRESCREEN_BYTES);
  limit -= limit % 2;
  if (limit >= 2 && limit < bytes.length) {
    const first = bytes[limit - 2] ?? 0;
    const second = bytes[limit - 1] ?? 0;
    const lastUnit =
      encoding === "utf16le"
        ? first | (second << 8)
        : (first << 8) | second;
    if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
      limit -= 2;
    }
  }
  return bytes.subarray(0, limit);
}

async function evaluateBomlessUtf16Endian(
  bytes: Uint8Array,
  encoding: "utf16le" | "utf16be",
  probe: (content: Uint8Array, encoding: string) => Promise<ProbeResult>,
): Promise<BomlessUtf16Candidate | undefined> {
  const decoderLabel = encoding === "utf16le" ? "utf-16le" : "utf-16be";
  const prefix = sliceBomlessUtf16Prefix(bytes, encoding);
  if (prefix.byteLength < 4) return undefined;
  let sampleText: string;
  try {
    sampleText = new TextDecoder(decoderLabel, { fatal: true }).decode(prefix);
  } catch {
    return undefined;
  }
  if (looksLikeBinary(sampleText)) return undefined;
  const inspected = inspectBomlessUtf16Text(sampleText);
  if (!inspected.valid) return undefined;
  if (inspected.strongScriptCount === 0 && inspected.whitespaceCount === 0) {
    return undefined;
  }
  if (prefix.byteLength < bytes.byteLength) {
    try {
      new TextDecoder(decoderLabel, { fatal: true }).decode(bytes);
    } catch {
      return undefined;
    }
  }
  const probeResult = await probe(bytes, encoding);
  if (probeResult.kind !== "valid") return undefined;
  return {
    encoding,
    probe: probeResult,
    score: scoreDecodedText(sampleText),
    strongScriptCount: inspected.strongScriptCount,
    whitespaceCount: inspected.whitespaceCount,
  };
}

export async function classifyBomlessUtf16(
  bytes: Uint8Array,
  expectedEncoding: string,
  probe: (content: Uint8Array, encoding: string) => Promise<ProbeResult>,
  isCancellationRequested: () => boolean,
): Promise<EncodingClassification | undefined> {
  if (bytes.length < 4 || bytes.length % 2 !== 0) {
    return undefined;
  }
  throwIfClassificationCancelled(isCancellationRequested);
  const evaluated: BomlessUtf16Candidate[] = [];
  for (const encoding of ["utf16le", "utf16be"] as const) {
    const candidate = await evaluateBomlessUtf16Endian(bytes, encoding, probe);
    if (candidate) evaluated.push(candidate);
  }
  if (evaluated.length === 0) return undefined;

  evaluated.sort((left, right) =>
    right.score.avgScore - left.score.avgScore ||
    right.score.score - left.score.score ||
    right.whitespaceCount - left.whitespaceCount,
  );
  const [top, second] = evaluated;
  if (!top) return undefined;
  const hasWhitespaceEdge =
    top.whitespaceCount >= 1 &&
    (!second || second.whitespaceCount === 0) &&
    top.score.avgScore >= 1.5;
  const hasNaturalTextEdge =
    top.strongScriptCount >= 2 &&
    top.score.nonAsciiCount >= 4 &&
    top.score.avgScore >= 2.0 &&
    top.score.score >= 12.0 &&
    (!second || (
      top.score.avgScore - second.score.avgScore >= 1.5 &&
      top.score.score - second.score.score >= 6.0
    ));
  if (hasWhitespaceEdge || hasNaturalTextEdge) {
    return classifiedEncoding(top.encoding, expectedEncoding, top.probe);
  }
  const plausible = evaluated.filter(
    (entry) => entry.score.avgScore >= 1.0 && (entry.strongScriptCount >= 2 || entry.whitespaceCount >= 1),
  );
  if (plausible.length === 0) return undefined;
  return {
    kind: "ambiguous",
    candidates: plausible.map((entry) => entry.encoding),
  };
}

export async function classifySingleByteWestern(
  bytes: Uint8Array,
  expectedEncoding: string,
  probe: (content: Uint8Array, encoding: string) => Promise<ProbeResult>,
  isCancellationRequested: () => boolean,
): Promise<EncodingClassification | undefined> {
  throwIfClassificationCancelled(isCancellationRequested);
  let hasWindows1252Special = false;
  let hasHighByte = false;
  for (const byte of bytes) {
    if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) || byte === 0x7f) {
      return undefined;
    }
    if (byte >= 0x80 && byte <= 0x9f) {
      if (WINDOWS1252_UNDEFINED_BYTES.has(byte)) {
        return undefined;
      }
      hasWindows1252Special = true;
      hasHighByte = true;
    } else if (byte >= 0xa0) {
      hasHighByte = true;
    }
  }
  if (!hasHighByte) return undefined;

  if (hasWindows1252Special) {
    const w1252 = await probe(bytes, "windows1252");
    return w1252.kind === "valid"
      ? classifiedEncoding("windows1252", expectedEncoding, w1252)
      : undefined;
  }

  const validCandidates: Array<{ readonly encoding: string; readonly probe: ProbeResult }> = [];
  for (const encoding of ["windows1252", "iso88591"] as const) {
    const result = await probe(bytes, encoding);
    if (result.kind === "valid") {
      validCandidates.push({ encoding, probe: result });
    }
  }
  const [onlyValid] = validCandidates;
  if (validCandidates.length === 1 && onlyValid) {
    return classifiedEncoding(onlyValid.encoding, expectedEncoding, onlyValid.probe);
  }
  if (validCandidates.length > 1) {
    return {
      kind: "ambiguous",
      candidates: validCandidates.map((entry) => entry.encoding),
    };
  }
  return undefined;
}

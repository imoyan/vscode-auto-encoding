import { isUnexpectedC0Control, scoreDecodedText } from "./decodedTextScore.js";

export { scoreDecodedText, type DecodedTextScore } from "./decodedTextScore.js";

const DEFAULT_MAX_PREVIEW_LENGTH = 100;
const LINE_WINDOW_LEAD = 20;
const LINE_WINDOW_TRIGGER = 40;
const LINE_SLICE_LIMIT = 512;

const MIN_LIKELY_NON_ASCII = 2;
const MIN_LIKELY_AVG_MARGIN = 1.5;
const MIN_LIKELY_TOTAL_MARGIN = 4.0;
const MIN_IDENTICAL_GROUP_AVG_SCORE = 1.0;
const MIN_IDENTICAL_GROUP_TOTAL_SCORE = 2.0;

export interface RankedEncodingCandidate {
  readonly encoding: string;
  readonly preview: string;
  readonly score: number;
  readonly avgScore: number;
  readonly nonAsciiCount: number;
  readonly likely: boolean;
  readonly equivalentToLikely?: boolean;
}

export interface CandidatePreviewOptions {
  readonly prefix?: string;
  readonly maxLength?: number;
}

export interface RankCandidatesOptions {
  readonly previewPrefix?: string;
  readonly maxPreviewLength?: number;
}

interface LineSpan {
  readonly start: number;
  readonly end: number;
  readonly nextOffset: number;
  readonly firstNonAscii: number;
  readonly firstNonWs: number;
}

function sanitizeAndCompact(segment: string, maxLength: number): string {
  const chars: string[] = [];
  for (let i = 0; i < segment.length; ) {
    const cp = segment.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;
    const control = isUnexpectedC0Control(cp) || (cp >= 0x80 && cp <= 0x9f);
    chars.push(control ? "\uFFFD" : segment.slice(i, i + step));
    i += step;
  }
  const compact = chars.join("").replace(/\s+/g, " ").trim();
  const codePoints = Array.from(compact);
  if (codePoints.length > maxLength) {
    return `${codePoints.slice(0, Math.max(1, maxLength - 3)).join("")}...`;
  }
  return compact;
}

function formatPreviewLine(
  lineNumber: number,
  snippet: string,
  prefix?: string,
): string {
  const head = prefix ? `${prefix} L${lineNumber}: ` : `L${lineNumber}: `;
  return `${head}${snippet}`;
}

function emptyPreviewText(prefix?: string): string {
  return prefix ? `${prefix}: (empty text)` : "(empty text)";
}

function readNextLineSpan(text: string, offset: number): LineSpan {
  const len = text.length;
  let firstNonAscii = -1;
  let firstNonWs = -1;
  let i = offset;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) {
      const nextOffset =
        code === 0x0d && i + 1 < len && text.charCodeAt(i + 1) === 0x0a ? i + 2 : i + 1;
      return { start: offset, end: i, nextOffset, firstNonAscii, firstNonWs };
    }
    if (firstNonWs < 0 && code !== 0x20 && code !== 0x09) {
      firstNonWs = i;
    }
    if (firstNonAscii < 0 && code >= 0x80) {
      firstNonAscii = i;
    }
    i += 1;
  }
  return { start: offset, end: len, nextOffset: len, firstNonAscii, firstNonWs };
}

function formatSpanPreview(
  text: string,
  span: LineSpan,
  focusIndex: number,
  lineNumber: number,
  maxLength: number,
  prefix?: string,
): string {
  const clampedFocus = Math.max(span.start, Math.min(span.end, focusIndex));
  const contentStart = span.firstNonWs >= 0 ? span.firstNonWs : span.start;
  let sliceStart = contentStart;
  let leadingEllipsis = false;

  if (clampedFocus > contentStart && clampedFocus - contentStart > LINE_WINDOW_TRIGGER) {
    sliceStart = Math.max(contentStart, clampedFocus - LINE_WINDOW_LEAD);
    const startCode = text.charCodeAt(sliceStart);
    if (startCode >= 0xdc00 && startCode <= 0xdfff && sliceStart > contentStart) {
      sliceStart -= 1;
    }
    leadingEllipsis = sliceStart > contentStart;
  }

  let sliceEnd = Math.min(span.end, sliceStart + LINE_SLICE_LIMIT);
  if (sliceEnd > sliceStart && sliceEnd < span.end) {
    const endCode = text.charCodeAt(sliceEnd - 1);
    if (endCode >= 0xd800 && endCode <= 0xdbff) {
      sliceEnd -= 1;
    }
  }

  const raw = text.slice(sliceStart, sliceEnd);
  const snippet = sanitizeAndCompact(leadingEllipsis ? `...${raw}` : raw, maxLength);
  return formatPreviewLine(lineNumber, snippet || "(empty text)", prefix);
}

function findFirstLineDiffOffset(
  entries: ReadonlyArray<{ readonly text: string }>,
  spans: readonly LineSpan[],
): number {
  const firstEntry = entries[0];
  const baseSpan = spans[0];
  if (!firstEntry || !baseSpan) return -1;
  const baseText = firstEntry.text;
  const baseLen = baseSpan.end - baseSpan.start;
  let earliestDiff = -1;

  for (let k = 1; k < entries.length; k += 1) {
    const entry = entries[k];
    const span = spans[k];
    if (!entry || !span) continue;
    const text = entry.text;
    const len = span.end - span.start;
    const minLen = Math.min(baseLen, len);
    const scanLimit = earliestDiff >= 0 ? Math.min(minLen, earliestDiff) : minLen;
    let diff = -1;

    for (let j = 0; j < scanLimit; j += 1) {
      if (baseText.charCodeAt(baseSpan.start + j) !== text.charCodeAt(span.start + j)) {
        diff = j;
        break;
      }
    }
    if (diff < 0 && baseLen !== len) {
      const lenDiff = minLen;
      if (earliestDiff < 0 || lenDiff < earliestDiff) {
        diff = lenDiff;
      }
    }
    if (diff >= 0 && (earliestDiff < 0 || diff < earliestDiff)) {
      earliestDiff = diff;
      if (earliestDiff === 0) return 0;
    }
  }

  return earliestDiff;
}

export function extractNonAsciiPreview(
  text: string,
  options: CandidatePreviewOptions = {},
): string {
  const maxLength = options.maxLength ?? DEFAULT_MAX_PREVIEW_LENGTH;
  const prefix = options.prefix;

  let offset = 0;
  let lineNumber = 1;
  let firstNonEmpty: { readonly lineNumber: number; readonly span: LineSpan } | undefined;

  while (offset < text.length) {
    const span = readNextLineSpan(text, offset);
    if (!firstNonEmpty && span.firstNonWs >= 0) {
      firstNonEmpty = { lineNumber, span };
    }
    if (span.firstNonAscii >= 0) {
      return formatSpanPreview(text, span, span.firstNonAscii, lineNumber, maxLength, prefix);
    }
    offset = span.nextOffset;
    lineNumber += 1;
  }

  if (firstNonEmpty) {
    return formatSpanPreview(
      text,
      firstNonEmpty.span,
      firstNonEmpty.span.firstNonWs,
      firstNonEmpty.lineNumber,
      maxLength,
      prefix,
    );
  }

  return emptyPreviewText(prefix);
}

function extractCandidatePreviews(
  entries: ReadonlyArray<{ readonly encoding: string; readonly text: string }>,
  options: CandidatePreviewOptions = {},
): string[] {
  const firstEntry = entries[0];
  if (!firstEntry) return [];
  if (entries.length === 1) {
    return [extractNonAsciiPreview(firstEntry.text, options)];
  }

  const maxLength = options.maxLength ?? DEFAULT_MAX_PREVIEW_LENGTH;
  const prefix = options.prefix;
  const offsets = entries.map(() => 0);
  let lineNumber = 1;
  let firstNonAscii: { readonly lineNumber: number; readonly spans: readonly LineSpan[] } | undefined;
  let firstNonEmpty: { readonly lineNumber: number; readonly spans: readonly LineSpan[] } | undefined;

  while (entries.some((entry, idx) => (offsets[idx] ?? entry.text.length) < entry.text.length)) {
    const spans = entries.map((entry, idx) => {
      const offset = offsets[idx] ?? entry.text.length;
      if (offset >= entry.text.length) {
        return {
          start: entry.text.length,
          end: entry.text.length,
          nextOffset: entry.text.length,
          firstNonAscii: -1,
          firstNonWs: -1,
        };
      }
      const span = readNextLineSpan(entry.text, offset);
      offsets[idx] = span.nextOffset;
      return span;
    });

    if (!firstNonEmpty && spans.some((span) => span.firstNonWs >= 0)) {
      firstNonEmpty = { lineNumber, spans };
    }

    if (spans.some((span) => span.firstNonAscii >= 0)) {
      if (!firstNonAscii) {
        firstNonAscii = { lineNumber, spans };
      }
      const diffOffset = findFirstLineDiffOffset(entries, spans);
      if (diffOffset >= 0) {
        return entries.map((entry, idx) => {
          const span = spans[idx];
          if (!span) return emptyPreviewText(prefix);
          const focusIndex = span.start + Math.min(diffOffset, span.end - span.start);
          return formatSpanPreview(entry.text, span, focusIndex, lineNumber, maxLength, prefix);
        });
      }
    }

    lineNumber += 1;
  }

  if (firstNonAscii) {
    return entries.map((entry, idx) => {
      const span = firstNonAscii.spans[idx];
      if (!span) return emptyPreviewText(prefix);
      const focusIndex =
        span.firstNonAscii >= 0
          ? span.firstNonAscii
          : span.firstNonWs >= 0
            ? span.firstNonWs
            : span.start;
      return formatSpanPreview(
        entry.text,
        span,
        focusIndex,
        firstNonAscii.lineNumber,
        maxLength,
        prefix,
      );
    });
  }

  if (firstNonEmpty) {
    return entries.map((entry, idx) => {
      const span = firstNonEmpty.spans[idx];
      if (!span || span.firstNonWs < 0) return emptyPreviewText(prefix);
      return formatSpanPreview(
        entry.text,
        span,
        span.firstNonWs,
        firstNonEmpty.lineNumber,
        maxLength,
        prefix,
      );
    });
  }

  return entries.map(() => emptyPreviewText(prefix));
}

export function rankDecodedCandidates(
  entries: ReadonlyArray<{ readonly encoding: string; readonly text: string }>,
  options: RankCandidatesOptions = {},
): RankedEncodingCandidate[] {
  const previews = extractCandidatePreviews(entries, {
    prefix: options.previewPrefix,
    maxLength: options.maxPreviewLength,
  });

  const scored = entries.map((entry, originalIndex) => {
    const { score, avgScore, nonAsciiCount, replacementCount } = scoreDecodedText(entry.text);
    return {
      encoding: entry.encoding,
      text: entry.text,
      preview: previews[originalIndex] ?? emptyPreviewText(options.previewPrefix),
      score,
      avgScore,
      nonAsciiCount,
      replacementCount,
      originalIndex,
    };
  });

  scored.sort((a, b) => {
    if (b.avgScore !== a.avgScore) return b.avgScore - a.avgScore;
    if (b.score !== a.score) return b.score - a.score;
    return a.originalIndex - b.originalIndex;
  });

  const top = scored[0];
  const secondDifferent = top ? scored.find((item) => item.text !== top.text) : undefined;
  const hasCompetingMargin =
    top !== undefined &&
    secondDifferent !== undefined &&
    top.score > 0 &&
    top.avgScore - secondDifferent.avgScore >= MIN_LIKELY_AVG_MARGIN &&
    top.score - secondDifferent.score >= MIN_LIKELY_TOTAL_MARGIN;
  const hasIdenticalNaturalConsensus =
    top !== undefined &&
    secondDifferent === undefined &&
    scored.length >= 2 &&
    top.avgScore >= MIN_IDENTICAL_GROUP_AVG_SCORE &&
    top.score >= MIN_IDENTICAL_GROUP_TOTAL_SCORE;
  const topIsLikely =
    top !== undefined &&
    top.nonAsciiCount >= MIN_LIKELY_NON_ASCII &&
    top.replacementCount === 0 &&
    (hasCompetingMargin || hasIdenticalNaturalConsensus);

  return scored.map((entry, index) => ({
    encoding: entry.encoding,
    preview: entry.preview,
    score: entry.score,
    avgScore: entry.avgScore,
    nonAsciiCount: entry.nonAsciiCount,
    likely: index === 0 && topIsLikely,
    ...(topIsLikely && top && entry.text === top.text ? { equivalentToLikely: true } : {}),
  }));
}

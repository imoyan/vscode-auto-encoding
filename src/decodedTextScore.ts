const MAX_SCORE_SAMPLES = 2_048;

export interface DecodedTextScore {
  readonly score: number;
  readonly avgScore: number;
  readonly nonAsciiCount: number;
  readonly replacementCount: number;
}

type CharCategory =
  | "ascii"
  | "hiragana"
  | "katakana"
  | "cjkPunct"
  | "cjkBasic"
  | "cjkCompat"
  | "cjkRare"
  | "hangul"
  | "commonSymbol"
  | "latinLetter"
  | "halfwidthKatakana"
  | "halfwidthKatakanaPunct"
  | "latin1Symbol"
  | "control"
  | "replacement"
  | "pua"
  | "boxDrawing"
  | "other";

function isJapaneseCore(category: CharCategory): boolean {
  return (
    category === "hiragana" ||
    category === "katakana" ||
    category === "cjkPunct" ||
    category === "cjkBasic" ||
    category === "cjkCompat"
  );
}

function isKanaOrCjkPunct(category: CharCategory): boolean {
  return category === "hiragana" || category === "katakana" || category === "cjkPunct";
}

function isAsciiLetter(code: number | undefined): boolean {
  return (
    code !== undefined &&
    ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a))
  );
}

function isLatinLetterCode(code: number | undefined): boolean {
  if (code === undefined) return false;
  if (code >= 0x00c0 && code <= 0x00ff && code !== 0x00d7 && code !== 0x00f7) {
    return true;
  }
  return code >= 0x0100 && code <= 0x017f;
}

function isLatinWordCode(code: number | undefined): boolean {
  return isAsciiLetter(code) || isLatinLetterCode(code);
}

function isCommonSymbol(cp: number): boolean {
  if (
    cp === 0x00a5 ||
    cp === 0x00a9 ||
    cp === 0x00ae ||
    cp === 0x00b0 ||
    cp === 0x00b1 ||
    cp === 0x00d7 ||
    cp === 0x00f7 ||
    cp === 0x20ac ||
    cp === 0x2122
  ) {
    return true;
  }
  if (cp >= 0x2010 && cp <= 0x2027) return true;
  if (cp >= 0x2030 && cp <= 0x203b) return true;
  if (cp >= 0x2160 && cp <= 0x217f) return true;
  if (cp >= 0x2190 && cp <= 0x21ff) return true;
  if (cp >= 0x2460 && cp <= 0x24ff) return true;
  if (cp >= 0x25a0 && cp <= 0x26ff) return true;
  return false;
}

function isBasicKanji(cp: number): boolean {
  return cp >= 0x4e00 && cp <= 0x9fff;
}

function isCompatKanji(cp: number): boolean {
  return cp >= 0xf900 && cp <= 0xfaff;
}

function isRareKanji(cp: number): boolean {
  return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x323af);
}

function isHangul(cp: number): boolean {
  return (
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x3130 && cp <= 0x318f)
  );
}

function classifyCodePoint(cp: number): CharCategory {
  if (cp < 0x80) return "ascii";
  if (cp === 0xfffd) return "replacement";
  if (cp <= 0x9f) return "control";
  if (cp >= 0x3040 && cp <= 0x309f) return "hiragana";
  if (cp >= 0x30a0 && cp <= 0x30ff) return "katakana";
  if (
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff01 && cp <= 0xff5e) ||
    (cp >= 0xffe0 && cp <= 0xffe6)
  ) {
    return "cjkPunct";
  }
  if (isBasicKanji(cp)) return "cjkBasic";
  if (isCompatKanji(cp)) return "cjkCompat";
  if (isRareKanji(cp)) return "cjkRare";
  if (isHangul(cp)) return "hangul";
  if (cp >= 0xff61 && cp <= 0xff65) return "halfwidthKatakanaPunct";
  if (cp >= 0xff66 && cp <= 0xff9f) return "halfwidthKatakana";
  if ((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xfff0 && cp <= 0xffff)) {
    return "pua";
  }
  if (isLatinLetterCode(cp)) return "latinLetter";
  if (isCommonSymbol(cp)) return "commonSymbol";
  if (cp >= 0x00a0 && cp <= 0x00bf) return "latin1Symbol";
  if (cp >= 0x2500 && cp <= 0x259f) return "boxDrawing";
  return "other";
}

export function isUnexpectedC0Control(cp: number): boolean {
  return (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) || cp === 0x7f;
}

export function scoreDecodedText(text: string): DecodedTextScore {
  const limit = text.length;
  let score = 0;
  let nonAsciiCount = 0;
  let sampledCount = 0;
  let replacementCount = 0;
  let prevCategory: CharCategory = "ascii";

  for (let i = 0; i < limit && sampledCount < MAX_SCORE_SAMPLES; ) {
    const cp = text.codePointAt(i);
    if (cp === undefined) break;
    const step = cp > 0xffff ? 2 : 1;

    if (cp < 0x80) {
      if (isUnexpectedC0Control(cp)) {
        score -= 8.0;
        sampledCount += 1;
        prevCategory = "control";
      } else {
        prevCategory = "ascii";
      }
      i += step;
      continue;
    }

    nonAsciiCount += 1;
    sampledCount += 1;
    const category = classifyCodePoint(cp);
    switch (category) {
      case "hiragana":
        score += 4.0;
        break;
      case "katakana":
        score += 3.5;
        break;
      case "cjkPunct":
        score += 2.5;
        break;
      case "cjkBasic":
        score += 2.0;
        break;
      case "cjkCompat":
        score += 1.0;
        break;
      case "cjkRare":
        score -= 0.5;
        break;
      case "hangul":
        score += 3.5;
        break;
      case "commonSymbol":
        score += 1.0;
        break;
      case "latinLetter": {
        const prevCode = i > 0 ? text.charCodeAt(i - 1) : undefined;
        const nextCode = i + step < limit ? text.charCodeAt(i + step) : undefined;
        score += isLatinWordCode(prevCode) || isLatinWordCode(nextCode) ? 1.5 : -1.5;
        break;
      }
      case "halfwidthKatakanaPunct":
        score -= 2.5;
        break;
      case "halfwidthKatakana":
        score -= 1.0;
        break;
      case "latin1Symbol":
        score -= 1.5;
        break;
      case "boxDrawing":
        score -= 0.5;
        break;
      case "pua":
        score -= 5.0;
        break;
      case "control":
        score -= 8.0;
        break;
      case "replacement":
        replacementCount += 1;
        score -= 12.0;
        break;
      default:
        break;
    }

    if (prevCategory === "hangul" && category === "hangul") {
      score += 1.5;
    } else if (isJapaneseCore(prevCategory) && isJapaneseCore(category)) {
      score += isKanaOrCjkPunct(prevCategory) || isKanaOrCjkPunct(category) ? 1.5 : 0.5;
    }

    prevCategory = category;
    i += step;
  }

  return {
    score,
    avgScore: sampledCount > 0 ? score / sampledCount : 0,
    nonAsciiCount,
    replacementCount,
  };
}

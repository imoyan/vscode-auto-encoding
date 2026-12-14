import {
  SJIS_JA,
  SJIS_GREETING,
  EUC_JA,
  AMBIGUOUS_KANA,
  TIED_KANJI,
  GB18030_ONLY,
  WIN1252_AA,
  WIN1252_AE,
  SJIS_JA_ASCII_OK,
} from "./encodingSamples.js";

export function testDecode(bytes: Uint8Array, encoding: string): string {
  if (encoding === "utf8" || encoding === "utf8bom") {
    const start = encoding === "utf8bom" && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    return new TextDecoder("utf-8").decode(bytes.subarray(start));
  }
  if (encoding === "shiftjis") return new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
  if (encoding === "eucjp") return new TextDecoder("euc-jp", { fatal: true }).decode(bytes);
  if (encoding === "gb18030") return new TextDecoder("gb18030", { fatal: true }).decode(bytes);
  if (encoding === "windows1252" || encoding === "iso88591") {
    return new TextDecoder("windows-1252", { fatal: true }).decode(bytes);
  }
  if (encoding === "utf16le" || encoding === "utf16be") {
    const start = (encoding === "utf16le" && bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (encoding === "utf16be" && bytes[0] === 0xfe && bytes[1] === 0xff) ? 2 : 0;
    const body = bytes.subarray(start);
    if (body.byteLength % 2 !== 0) throw new Error("odd utf16");
    const le = encoding === "utf16le" ? body : Uint8Array.from(body, (_, i) => body[i % 2 === 0 ? i + 1 : i - 1]!);
    return new TextDecoder("utf-16le", { fatal: true }).decode(le);
  }
  throw new Error(`unsupported test encoding: ${encoding}`);
}

export function testEncode(text: string, encoding: string): Uint8Array {
  if (encoding === "utf8") return new TextEncoder().encode(text);
  if (encoding === "utf8bom") return Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
  if (encoding === "windows1252" || encoding === "iso88591") {
    const out: number[] = [];
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      if (code > 0xff || (code >= 0x80 && code <= 0x9f)) throw new Error("unrepresentable in single-byte");
      out.push(code);
    }
    return Uint8Array.from(out);
  }
  if (Array.from(text).every((ch) => ch.charCodeAt(0) < 0x80)) return new TextEncoder().encode(text);
  if (encoding === "shiftjis") {
    if (text === "日本語\n") return SJIS_JA;
    if (text === "こんにちは世界\n") return SJIS_GREETING;
    if (text === "説明: ok\n") return SJIS_JA_ASCII_OK;
    if (text === "､｢､､\n") return AMBIGUOUS_KANA;
    if (text === "// ASCII header line 1\n// ASCII header line 2\n､｢､､\n") {
      return Uint8Array.from([...new TextEncoder().encode("// ASCII header line 1\n// ASCII header line 2\n"), ...AMBIGUOUS_KANA]);
    }
    if (text === "濛\n") return WIN1252_AA;
    if (text === "琲\n") return WIN1252_AE;
    if (text === "琲琲\n") return TIED_KANJI;
    throw new Error("unrepresentable in shiftjis fixture");
  }
  if (encoding === "eucjp") {
    if (text === "日本語\n") return EUC_JA;
    if (text === "あい\n") return AMBIGUOUS_KANA;
    if (text === "// ASCII header line 1\n// ASCII header line 2\nあい\n") {
      return Uint8Array.from([...new TextEncoder().encode("// ASCII header line 1\n// ASCII header line 2\n"), ...AMBIGUOUS_KANA]);
    }
    if (text === "琥\n") return WIN1252_AE;
    if (text === "琥琥\n") return TIED_KANJI;
    throw new Error("unrepresentable in eucjp fixture");
  }
  if (encoding === "gb18030") {
    if (text === new TextDecoder("gb18030", { fatal: true }).decode(GB18030_ONLY)) return GB18030_ONLY;
    if (text === new TextDecoder("gb18030", { fatal: true }).decode(SJIS_GREETING)) return SJIS_GREETING;
    throw new Error("unrepresentable in gb18030 fixture");
  }
  throw new Error(`unsupported test encoding: ${encoding}`);
}

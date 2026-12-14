import { type harness } from "./usabilityHarness.js";

export function installMultiEncodingCodec(h: Awaited<ReturnType<typeof harness>>): void {
  const sjisKnown = new Map<string, readonly number[]>([
    ["日", [0x93, 0xfa]],
    ["本", [0x96, 0x7b]],
    ["語", [0x8c, 0xea]],
    ["Ⅰ", [0x87, 0x54]],
    ["ｱ", [0xb1]],
    ["ア", [0x83, 0x41]],
  ]);
  const eucKnown = new Map<string, readonly number[]>([
    ["あ", [0xa4, 0xa2]],
    ["い", [0xa4, 0xa4]],
  ]);
  const encodeTable = (
    text: string,
    map: ReadonlyMap<string, readonly number[]>,
    encodingName: string,
  ) => {
    const out: number[] = [];
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      if (code <= 0x7f) {
        out.push(code);
        continue;
      }
      if (encodingName === "shiftjis" && code >= 0xff61 && code <= 0xff9f) {
        out.push(code - 0xff61 + 0xa1);
        continue;
      }
      const entry = map.get(ch);
      if (!entry) throw new Error(`unrepresentable in ${encodingName}: ${ch}`);
      out.push(...entry);
    }
    return Uint8Array.from(out);
  };
  h.workspace.decode = async (bytes, options) => {
    if (options.encoding === "utf8" || options.encoding === "utf8bom") {
      const start =
        options.encoding === "utf8bom" &&
        bytes[0] === 0xef &&
        bytes[1] === 0xbb &&
        bytes[2] === 0xbf
          ? 3
          : 0;
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start));
    }
    if (options.encoding === "shiftjis") return new TextDecoder("shift_jis", { fatal: true }).decode(bytes);
    if (options.encoding === "eucjp") return new TextDecoder("euc-jp", { fatal: true }).decode(bytes);
    if (options.encoding === "windows1252") {
      return new TextDecoder("windows-1252", { fatal: true }).decode(bytes);
    }
    if (options.encoding === "iso88591") {
      return Array.from(bytes, (value) => String.fromCharCode(value)).join("");
    }
    throw new Error(`unsupported fixture encoding: ${options.encoding}`);
  };
  h.workspace.encode = async (text, options) => {
    if (options.encoding === "utf8") return new TextEncoder().encode(text);
    if (options.encoding === "utf8bom") {
      return Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
    }
    if (options.encoding === "shiftjis") return encodeTable(text, sjisKnown, "shiftjis");
    if (options.encoding === "eucjp") return encodeTable(text, eucKnown, "eucjp");
    if (options.encoding === "windows1252" || options.encoding === "iso88591") {
      return Uint8Array.from(text, (ch) => {
        const code = ch.charCodeAt(0);
        if (code === 0x0192) return 0x83;
        if (code > 0xff || (code >= 0x80 && code <= 0x9f)) {
          throw new Error("unrepresentable single-byte");
        }
        return code;
      });
    }
    throw new Error(`unsupported fixture encoding: ${options.encoding}`);
  };
}

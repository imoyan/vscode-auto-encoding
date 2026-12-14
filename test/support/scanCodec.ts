import { EncodingCodec } from "../../src/conversionCore.js";

export const codec: EncodingCodec = {
  async decode(bytes, encoding) {
    if (encoding === "utf8" || encoding === "utf8bom") {
      const offset = encoding === "utf8bom" && bytes[0] === 0xef ? 3 : 0;
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(offset));
    }
    if (encoding === "windows1252" || encoding === "iso88591") {
      return Array.from(bytes, (value) => String.fromCharCode(value)).join("");
    }
    if (encoding === "utf16le" || encoding === "utf16be") {
      return new TextDecoder("utf-16le", { fatal: true }).decode(
        encoding === "utf16le" ? bytes : swapBytePairs(bytes),
      );
    }
    throw new Error(`unsupported test encoding: ${encoding}`);
  },
  async encode(text, encoding) {
    if (encoding === "utf8") {
      return new TextEncoder().encode(text);
    }
    if (encoding === "utf8bom") {
      return new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
    }
    if (encoding === "windows1252" || encoding === "iso88591") {
      if (Array.from(text).some((character) => character.charCodeAt(0) > 0xff)) {
        throw new Error("not representable");
      }
      return new Uint8Array(Array.from(text, (character) => character.charCodeAt(0)));
    }
    if (encoding === "utf16le" || encoding === "utf16be") {
      const bytes = Buffer.from(text, "utf16le");
      return encoding === "utf16le" ? bytes : swapBytePairs(bytes);
    }
    throw new Error(`unsupported test encoding: ${encoding}`);
  },
};

export function swapBytePairs(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength % 2 !== 0) {
    throw new Error("odd UTF-16 byte length");
  }
  const swapped = Uint8Array.from(bytes);
  for (let index = 0; index < swapped.length; index += 2) {
    [swapped[index], swapped[index + 1]] = [swapped[index + 1]!, swapped[index]!];
  }
  return swapped;
}

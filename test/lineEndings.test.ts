import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyEncoding,
  classifyConsistentLineEndings,
  classifyLineEndings,
  isExpectedEncodingForLineEndings,
  detectLineEndingChange,
} from "../src/scanCore.js";
import { codec } from "./support/scanCodec.js";

test("withholds line endings when ambiguous encodings disagree", () => {
  const bytes = new TextEncoder().encode("a\n");
  assert.equal(
    classifyConsistentLineEndings(
      bytes,
      { kind: "ambiguous", candidates: ["utf8", "utf16le"] },
      "utf16le",
    ),
    undefined,
  );
  assert.deepEqual(
    classifyConsistentLineEndings(
      new TextEncoder().encode("one line"),
      { kind: "ambiguous", candidates: ["utf8", "utf16le"] },
      "utf16le",
    ),
    { kind: "none", styles: [] },
  );
});

test("recognizes LF, CRLF, CR, and files without line endings", () => {
  assert.deepEqual(classifyLineEndings(new TextEncoder().encode("a\nb\n")), {
    kind: "lf",
    styles: ["lf"],
  });
  assert.deepEqual(classifyLineEndings(new TextEncoder().encode("a\r\nb\r\n")), {
    kind: "crlf",
    styles: ["crlf"],
  });
  assert.deepEqual(classifyLineEndings(new TextEncoder().encode("a\rb\r")), {
    kind: "cr",
    styles: ["cr"],
  });
  assert.deepEqual(classifyLineEndings(new TextEncoder().encode("one line")), {
    kind: "none",
    styles: [],
  });
});

test("reports mixed line endings without double-counting CRLF", () => {
  assert.deepEqual(classifyLineEndings(new TextEncoder().encode("a\r\nb\nc\r")), {
    kind: "mixed",
    styles: ["lf", "crlf", "cr"],
  });
});

test("recognizes UTF-16 line endings", () => {
  const utf16le = new Uint8Array([0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0, 0x62, 0]);
  assert.deepEqual(classifyLineEndings(utf16le), {
    kind: "crlf",
    styles: ["crlf"],
  });
});

test("verifies the encoding before interpreting HEAD line endings", async () => {
  assert.equal(
    await isExpectedEncodingForLineEndings(
      new Uint8Array([0xc3, 0xa9, 0x0a]),
      "windows1252",
      codec,
    ),
    true,
  );
  assert.equal(
    await isExpectedEncodingForLineEndings(
      Buffer.from("a\n", "utf16le"),
      "utf16le",
      codec,
    ),
    true,
  );
  assert.equal(
    await isExpectedEncodingForLineEndings(
      Buffer.from("「日本語」\n", "utf16le"),
      "utf16le",
      codec,
    ),
    true,
  );
  assert.equal(
    await isExpectedEncodingForLineEndings(
      new TextEncoder().encode("a\nb\n"),
      "utf16le",
      codec,
    ),
    false,
  );
  assert.equal(
    await isExpectedEncodingForLineEndings(
      Buffer.from("あい", "utf16le"),
      "utf16le",
      codec,
    ),
    true,
  );
});

test("detects line ending changes only after a baseline exists", () => {
  const lf = { kind: "lf", styles: ["lf"] } as const;
  assert.equal(detectLineEndingChange(undefined, lf), undefined);
  assert.equal(detectLineEndingChange(lf, lf), undefined);
  assert.deepEqual(detectLineEndingChange({ kind: "crlf", styles: ["crlf"] }, lf), {
    from: "crlf",
    to: "lf",
    fromStyles: ["crlf"],
    toStyles: ["lf"],
  });
  assert.deepEqual(
    detectLineEndingChange(
      { kind: "mixed", styles: ["lf", "crlf"] },
      { kind: "mixed", styles: ["lf", "cr"] },
    ),
    {
      from: "mixed",
      to: "mixed",
      fromStyles: ["lf", "crlf"],
      toStyles: ["lf", "cr"],
    },
  );
  assert.equal(
    detectLineEndingChange(
      { kind: "mixed" },
      { kind: "mixed", styles: ["lf", "cr"] },
    ),
    undefined,
  );
});

test("skips ASCII control streams and withholds their line endings", async () => {
  const bytes = new Uint8Array([1, 2, 3, 10]);
  const result = await classifyEncoding(bytes, "utf8", codec);
  assert.equal(result.kind, "skip");
  assert.equal(classifyConsistentLineEndings(bytes, result, "utf8"), undefined);
});

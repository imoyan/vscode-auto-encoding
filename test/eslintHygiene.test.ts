import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";
import { ESLint } from "eslint";

const repoRoot = process.cwd();
const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfig: [
    {
      files: ["src/**/*.ts", "test/**/*.ts", "tools/**/*.ts", "tools/**/*.mts"],
      languageOptions: {
        parserOptions: {
          project: null,
        },
      },
    },
  ],
});

async function lintSnippet(relativePath: string, code: string) {
  const [result] = await eslint.lintText(code, {
    filePath: path.join(repoRoot, relativePath),
  });
  assert.ok(result, `Expected ESLint result for ${relativePath}`);
  return result.messages;
}

const SRC_FILE_PATH = "src/fileLimits.ts";
const TEST_FILE_PATH = "test/rules.test.ts";
const TOOL_FILE_PATH = "tools/packageVsix.mjs";

test("rejects explicit any with self-correcting guidance", async () => {
  const messages = await lintSnippet(
    SRC_FILE_PATH,
    "export function parse(value: any): unknown {\n  return value;\n}\n",
  );
  const hit = messages.find((m) => m.ruleId === "auto-encoding/no-explicit-any");
  assert.ok(hit, `Expected no-explicit-any error, got: ${JSON.stringify(messages)}`);
  assert.match(hit.message, /unknown/i);
  assert.match(hit.message, /type guard/i);
});

test("rejects non-null assertions in src/ with self-correcting guidance", async () => {
  const messages = await lintSnippet(
    SRC_FILE_PATH,
    "export function first(items: readonly string[]): string {\n  return items[0]!;\n}\n",
  );
  const hit = messages.find((m) => m.ruleId === "auto-encoding/no-non-null-assertion");
  assert.ok(hit, `Expected no-non-null-assertion error, got: ${JSON.stringify(messages)}`);
  assert.match(hit.message, /guard/i);
});

test("rejects double assertions through unknown in src/ with self-correcting guidance", async () => {
  const messages = await lintSnippet(
    SRC_FILE_PATH,
    "export function cast(input: object): string {\n  return input as unknown as string;\n}\n",
  );
  const hit = messages.find((m) => m.ruleId === "auto-encoding/no-double-assertion");
  assert.ok(hit, `Expected no-double-assertion error, got: ${JSON.stringify(messages)}`);
  assert.match(hit.message, /conversionBackup\.ts/);
});

test("rejects eslint-disable and @ts-* suppressions across src/, test/, and tools/", async () => {
  const cases = [
    { path: SRC_FILE_PATH, code: "/* eslint-disable */\nexport const x: any = 1;\n" },
    {
      path: SRC_FILE_PATH,
      code: "// eslint-disable-next-line auto-encoding/no-explicit-any\nexport const x: any = 1;\n",
    },
    { path: SRC_FILE_PATH, code: "// @ts-expect-error bypass\nexport const x = 1;\n" },
    { path: TEST_FILE_PATH, code: "// @ts-ignore bypass\nexport const x = 1;\n" },
    { path: TOOL_FILE_PATH, code: "// eslint-disable-next-line no-unused-vars\nconst x = 1;\n" },
  ];
  for (const entry of cases) {
    const messages = await lintSnippet(entry.path, entry.code);
    const hit = messages.find((m) => m.ruleId === "auto-encoding/no-suppression-comments");
    assert.ok(
      hit,
      `Expected no-suppression-comments for ${entry.path}:\n${entry.code}\ngot: ${JSON.stringify(messages)}`,
    );
    assert.match(hit.message, /underlying/i);
  }
});

test("rejects internal comments and non-exported JSDoc in src/ while allowing exported API JSDoc", async () => {
  const rejectedCases = [
    "// internal note\nexport const x = 1;\n",
    "/* internal block */\nexport const x = 1;\n",
    "/** Internal helper JSDoc */\nfunction helper(): number {\n  return 1;\n}\nexport const x = helper();\n",
    "export class Box {\n  /** Private detail */\n  private value = 1;\n  public read(): number {\n    return this.value;\n  }\n}\n",
  ];
  for (const snippet of rejectedCases) {
    const messages = await lintSnippet(SRC_FILE_PATH, snippet);
    const hit = messages.find((m) => m.ruleId === "auto-encoding/no-internal-comments");
    assert.ok(hit, `Expected no-internal-comments for:\n${snippet}\ngot: ${JSON.stringify(messages)}`);
    assert.match(hit.message, /exported public API/i);
  }

  const allowedSnippet = [
    "/// <reference types=\"node\" />",
    "/* License: MIT */",
    "/** Public exported helper documentation. */",
    "export function formatLabel(name: string): string {",
    "  return name;",
    "}",
    "/** Public exported class documentation. */",
    "export class Reader {",
    "  /** Public method documentation. */",
    "  public read(): string {",
    "    return formatLabel(\"utf8\");",
    "  }",
    "}",
    "",
  ].join("\n");
  const allowedMessages = await lintSnippet(SRC_FILE_PATH, allowedSnippet);
  assert.deepEqual(
    allowedMessages.filter((m) => m.ruleId?.startsWith("auto-encoding/")),
    [],
  );
});

test("rejects fake Source: bypass comments and src imports of test/tools/devDependencies", async () => {
  const fakeAttribution = await lintSnippet(
    SRC_FILE_PATH,
    "// internal note mentioning Source: nowhere\nexport const x = 1;\n",
  );
  assert.ok(
    fakeAttribution.some((m) => m.ruleId === "auto-encoding/no-internal-comments"),
    `Expected fake Source: comment to be rejected, got: ${JSON.stringify(fakeAttribution)}`,
  );

  for (const snippet of [
    "import { x } from '../test/helpers';\nexport const y = x;\n",
    "import { x } from '../tools/packageVsix.mjs';\nexport const y = x;\n",
    "import * as esbuild from 'esbuild';\nexport const y = esbuild;\n",
  ]) {
    const messages = await lintSnippet(SRC_FILE_PATH, snippet);
    assert.ok(
      messages.some((m) => m.ruleId === "no-restricted-imports"),
      `Expected no-restricted-imports for:\n${snippet}\ngot: ${JSON.stringify(messages)}`,
    );
  }
});

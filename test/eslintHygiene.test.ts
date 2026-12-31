import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { ESLint } from "eslint";

const repoRoot = process.cwd();
const suppressionCheckerPath = path.join(repoRoot, "tools/checkSuppressions.mjs");
function runSuppressionChecker(fileName: string, code: string) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-encoding-suppress-"));
  try {
    const filePath = path.join(tempDir, path.basename(fileName));
    fs.writeFileSync(filePath, code, "utf8");
    return spawnSync(process.execPath, [suppressionCheckerPath, filePath], {
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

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

test("rejects blanket/unreasoned suppressions and @ts-ignore while allowing reasoned scoped ones", async () => {
  const rejectedCases = [
    { path: SRC_FILE_PATH, code: "/* eslint-disable */\nexport const x: any = 1;\n" },
    {
      path: SRC_FILE_PATH,
      code: "// eslint-disable-next-line auto-encoding/no-explicit-any\nexport const x: any = 1;\n",
    },
    {
      path: SRC_FILE_PATH,
      code: "// eslint-disable-next-line auto-encoding/no-explicit-any -- external API boundary\nexport const x: any = 1;\n",
    },
    {
      path: SRC_FILE_PATH,
      code: "// eslint-disable-next-line no-eval -- bypass\nexport const x = 1;\n",
    },
    {
      path: SRC_FILE_PATH,
      code: "// eslint-disable-next-line no-restricted-imports -- bypass\nexport const x = 1;\n",
    },
    {
      path: SRC_FILE_PATH,
      code: "/**\n * eslint-disable-next-line no-console -- ok\n * eslint-disable\n */\nexport const x = 1;\n",
    },
    { path: SRC_FILE_PATH, code: "// @ts-expect-error bypass\nexport const x = 1;\n" },
    { path: TEST_FILE_PATH, code: "// @ts-ignore -- even with reason\nexport const x = 1;\n" },
    { path: TOOL_FILE_PATH, code: "// eslint-disable-next-line no-unused-vars\nconst x = 1;\n" },
  ];
  for (const entry of rejectedCases) {
    const result = runSuppressionChecker(entry.path, entry.code);
    assert.equal(
      result.status,
      1,
      `Expected disallowed suppression for ${entry.path}:\n${entry.code}\nstderr: ${result.stderr}`,
    );
    assert.match(result.stderr, /Disallowed suppression comment/);
  }

  const allowedCases = [
    {
      path: TOOL_FILE_PATH,
      code: '// eslint-disable-next-line no-console -- CLI output\nconsole.log("ok");\n',
    },
    {
      path: TOOL_FILE_PATH,
      code: '/**\n * eslint-disable-next-line no-console -- CLI output\n */\nconsole.log("ok");\n',
    },
    {
      path: SRC_FILE_PATH,
      code: "// @ts-expect-error -- upstream type gap\nexport const x: number = 'a';\n",
    },
    {
      path: SRC_FILE_PATH,
      code: "// HOLD: VS Code host quirk\nexport const x = 1;\n",
    },
  ];
  for (const entry of allowedCases) {
    const result = runSuppressionChecker(entry.path, entry.code);
    assert.equal(
      result.status,
      0,
      `Expected reasoned suppression or comment to pass for:\n${entry.code}\nstderr: ${result.stderr}`,
    );
    const messages = await lintSnippet(entry.path, entry.code);
    assert.deepEqual(
      messages.filter((m) => m.ruleId === "auto-encoding/no-suppression-comments"),
      [],
      `Expected reasoned suppression or comment to pass ESLint for:\n${entry.code}`,
    );
  }
});

test("rejects src imports of test/tools/devDependencies", async () => {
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

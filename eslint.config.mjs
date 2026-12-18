import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import { hygienePlugin } from "./tools/eslintHygienePlugin.mjs";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ["dist/**"],
  },
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
    },
    plugins: {
      "auto-encoding": hygienePlugin,
    },
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["src/**/*.ts", "test/**/*.ts", "tools/**/*.ts", "tools/**/*.mts", "tools/**/*.mjs", "*.mjs"],
    rules: {
      "auto-encoding/no-suppression-comments": "error",
    },
  },
  {
    files: ["src/**/*.ts", "test/**/*.ts", "tools/**/*.ts", "tools/**/*.mts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.json",
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "auto-encoding/no-explicit-any": "error",
    },
  },
  {
    files: ["tools/**/*.mjs", "*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        process: "readonly",
      },
    },
    rules: {
      "auto-encoding/no-explicit-any": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "auto-encoding/no-non-null-assertion": "error",
      "auto-encoding/no-double-assertion": "error",
      "auto-encoding/no-internal-comments": "error",
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@eslint/js", message: "Do not import devDependencies from src/." },
            { name: "@types/node", message: "Do not import devDependencies from src/." },
            { name: "@types/vscode", message: "Do not import devDependencies from src/." },
            { name: "@vscode/vsce", message: "Do not import devDependencies from src/." },
            { name: "esbuild", message: "Do not import devDependencies from src/." },
            { name: "eslint", message: "Do not import devDependencies from src/." },
            { name: "tsx", message: "Do not import devDependencies from src/." },
            { name: "typescript", message: "Do not import devDependencies from src/." },
            { name: "typescript-eslint", message: "Do not import devDependencies from src/." },
          ],
          patterns: [
            {
              group: ["../test/**", "../tools/**", "../../test/**", "../../tools/**"],
              message: "src/ must not import test/ or tools/ modules.",
            },
          ],
        },
      ],
    },
  },
);

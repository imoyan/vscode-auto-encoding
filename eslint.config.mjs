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
    files: ["src/**/*.ts", "test/**/*.ts", "tools/**/*.ts", "tools/**/*.mts", "tools/**/*.mjs"],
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
    files: ["src/**/*.ts"],
    rules: {
      "auto-encoding/no-non-null-assertion": "error",
      "auto-encoding/no-double-assertion": "error",
      "auto-encoding/no-internal-comments": "error",
    },
  },
);

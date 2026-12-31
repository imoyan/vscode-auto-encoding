export const SUPPRESSION_COMMENT_PATTERN =
  /^\s*(?:\*+\s*)?(?:eslint-disable(?:-next-line|-line)?(?=$|\s|--)|@ts-(?:ignore|expect-error|nocheck)(?=$|[^a-zA-Z0-9_-]))/mu;
const VALID_RULE_NAME_PATTERN = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*$/iu;
const FORBIDDEN_ESLINT_SUPPRESSION_RULES = new Set([
  "no-eval",
  "no-implied-eval",
  "no-new-func",
  "no-script-url",
  "no-unsafe-finally",
  "no-unsafe-negation",
  "no-unsafe-optional-chaining",
  "no-restricted-globals",
  "no-restricted-imports",
  "no-restricted-properties",
  "no-restricted-syntax",
  "@typescript-eslint/no-explicit-any",
  "@typescript-eslint/no-non-null-assertion",
  "@typescript-eslint/no-unsafe-assignment",
  "@typescript-eslint/no-unsafe-call",
  "@typescript-eslint/no-unsafe-member-access",
  "@typescript-eslint/no-unsafe-return",
  "@typescript-eslint/no-unsafe-argument",
  "@typescript-eslint/no-unsafe-function-type",
  "@typescript-eslint/ban-ts-comment",
  "@typescript-eslint/no-implied-eval",
  "react/no-danger",
  "react/no-danger-with-children",
  "react-dom/no-dangerously-set-innerhtml",
  "react-hooks/rules-of-hooks",
]);
const FORBIDDEN_ESLINT_SUPPRESSION_PREFIXES = [
  "auto-encoding/",
  "security/",
  "security-node/",
  "no-unsanitized/",
  "hygiene/",
];

function isForbiddenEslintRule(rule) {
  const lower = rule.toLowerCase();
  if (FORBIDDEN_ESLINT_SUPPRESSION_RULES.has(lower)) return true;
  return FORBIDDEN_ESLINT_SUPPRESSION_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function normalizeCommentLines(value) {
  return value
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map((line) => line.replace(/^\s*\*+\s*/u, "").trim())
    .filter(Boolean);
}

function isAllowedSingleSuppressionDirective(line) {
  const expectErrorMatch = /^@ts-expect-error(?:\s+--\s+(\S[\s\S]*)|\s+([\s\S]*))?$/u.exec(line);
  if (expectErrorMatch) {
    return Boolean(expectErrorMatch[1]?.trim());
  }
  if (/@ts-(?:ignore|nocheck)\b/u.test(line)) return false;
  const eslintMatch = /^eslint-disable-next-line\s+([\s\S]*)$/u.exec(line);
  if (!eslintMatch) return false;
  const sep = /^(.*?)\s+--\s+(\S[\s\S]*)$/su.exec(eslintMatch[1] ?? "");
  if (!sep) return false;
  const rules = (sep[1] ?? "").split(/[\s,]+/u).map((token) => token.trim()).filter(Boolean);
  return (
    rules.length > 0 &&
    rules.every((rule) => VALID_RULE_NAME_PATTERN.test(rule) && !isForbiddenEslintRule(rule))
  );
}

export function isAllowedSuppressionComment(value) {
  const directiveLines = normalizeCommentLines(value).filter((line) =>
    SUPPRESSION_COMMENT_PATTERN.test(line),
  );
  return directiveLines.length > 0 && directiveLines.every(isAllowedSingleSuppressionDirective);
}

function isDoubleAssertionThroughUnknownOrAny(node) {
  const inner = node.expression;
  if (!inner || (inner.type !== "TSAsExpression" && inner.type !== "TSTypeAssertion")) {
    return false;
  }
  const innerType = inner.typeAnnotation?.type;
  return innerType === "TSUnknownKeyword" || innerType === "TSAnyKeyword";
}

export const hygienePlugin = {
  rules: {
    "no-explicit-any": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow explicit `any` types.",
        },
        schema: [],
        messages: {
          forbidden:
            "Avoid explicit `any`. Use `unknown` with explicit runtime type guards or define a narrow interface instead.",
        },
      },
      create(context) {
        return {
          TSAnyKeyword(node) {
            context.report({ node, messageId: "forbidden" });
          },
        };
      },
    },
    "no-non-null-assertion": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow non-null assertions (`!`) in extension source.",
        },
        schema: [],
        messages: {
          forbidden:
            "Avoid non-null assertions (`!`) in src/. Narrow null/undefined with an explicit guard, destructuring check, or safe fallback instead.",
        },
      },
      create(context) {
        return {
          TSNonNullExpression(node) {
            context.report({ node, messageId: "forbidden" });
          },
        };
      },
    },
    "no-double-assertion": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow double type assertions through `unknown` or `any`.",
        },
        schema: [],
        messages: {
          forbidden:
            "Avoid double assertions (`as unknown as T`). Validate untrusted data with explicit type guards and construct the typed value instead (see src/conversionBackup.ts).",
        },
      },
      create(context) {
        const check = (node) => {
          if (isDoubleAssertionThroughUnknownOrAny(node)) {
            context.report({ node, messageId: "forbidden" });
          }
        };
        return {
          TSAsExpression: check,
          TSTypeAssertion: check,
        };
      },
    },
    "no-suppression-comments": {
      meta: {
        type: "problem",
        docs: {
          description: "Disallow @ts-ignore, @ts-nocheck, blanket/unreasoned eslint-disable, and unreasoned @ts-expect-error.",
        },
        schema: [],
        messages: {
          forbidden:
            "Avoid blanket or unreasoned lint/type suppressions (`@ts-ignore`, `@ts-nocheck`, bare `eslint-disable`, or unreasoned `@ts-expect-error`). Fix the underlying issue, or use `eslint-disable-next-line <rule> -- <reason>` or `@ts-expect-error -- <reason>` for non-safety checks.",
        },
      },
      create(context) {
        return {
          Program() {
            const { sourceCode } = context;
            for (const comment of sourceCode.getAllComments()) {
              if (
                SUPPRESSION_COMMENT_PATTERN.test(comment.value) &&
                !isAllowedSuppressionComment(comment.value)
              ) {
                context.report({ loc: comment.loc, messageId: "forbidden" });
              }
            }
          },
        };
      },
    },
  },
};

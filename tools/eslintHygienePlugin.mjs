const SUPPRESSION_COMMENT_PATTERN =
  /^\s*(?:\*+\s*)?(?:eslint-disable(?:-next-line|-line)?(?=$|\s|--)|@ts-(?:ignore|expect-error|nocheck)(?=$|[^a-zA-Z0-9_-]))/mu;
const THIRD_PARTY_ATTRIBUTION_PATTERN =
  /^\s*\*?\s*(?:@license\b|(?:Source|License):\s*(?:https?:\/\/|SPDX-License-Identifier:|MIT\b|Apache-2\.0\b|ISC\b|BSD\b))/mu;
const TRIPLE_SLASH_REFERENCE_PATTERN = /^\/\s*<reference\b/u;

const PUBLIC_MEMBER_TYPES = new Set([
  "MethodDefinition",
  "PropertyDefinition",
  "TSMethodSignature",
  "TSPropertySignature",
]);

function isPublicExportMember(node) {
  if (!node || !PUBLIC_MEMBER_TYPES.has(node.type)) {
    return false;
  }
  if (node.accessibility === "private" || node.accessibility === "protected") {
    return false;
  }
  if (node.key?.type === "PrivateIdentifier") {
    return false;
  }
  let current = node.parent;
  while (current) {
    if (
      current.type === "ExportNamedDeclaration" ||
      current.type === "ExportDefaultDeclaration"
    ) {
      return true;
    }
    if (
      current.type === "BlockStatement" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      return false;
    }
    current = current.parent;
  }
  return false;
}

function isExportedApiJsdoc(comment, sourceCode) {
  if (comment.type !== "Block") {
    return false;
  }
  if (!comment.value.startsWith("*") || comment.value === "*") {
    return false;
  }
  const nextToken = sourceCode.getTokenAfter(comment, { includeComments: false });
  if (!nextToken) {
    return false;
  }
  let node = sourceCode.getNodeByRangeIndex(nextToken.range[0]);
  while (node && node.range[0] === nextToken.range[0]) {
    if (
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportDefaultDeclaration" ||
      isPublicExportMember(node)
    ) {
      return true;
    }
    node = node.parent;
  }
  return false;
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
          description: "Disallow inline eslint-disable and @ts-* suppression comments.",
        },
        schema: [],
        messages: {
          forbidden:
            "Do not suppress type or lint checks with inline `eslint-disable` or `@ts-*` directives. Fix the underlying type, runtime guard, or ESLint configuration instead.",
        },
      },
      create(context) {
        return {
          Program() {
            const { sourceCode } = context;
            for (const comment of sourceCode.getAllComments()) {
              if (SUPPRESSION_COMMENT_PATTERN.test(comment.value)) {
                context.report({ loc: comment.loc, messageId: "forbidden" });
              }
            }
          },
        };
      },
    },
    "no-internal-comments": {
      meta: {
        type: "suggestion",
        docs: {
          description: "Allow only exported public API JSDoc and required attribution/reference comments in src/.",
        },
        schema: [],
        messages: {
          forbidden:
            "Avoid internal comments in src/. Keep JSDoc (`/** ... */`) on exported public API declarations only, and express internal intent through clear naming, types, and tests under test/.",
        },
      },
      create(context) {
        return {
          Program() {
            const { sourceCode } = context;
            for (const comment of sourceCode.getAllComments()) {
              if (SUPPRESSION_COMMENT_PATTERN.test(comment.value)) {
                continue;
              }
              if (
                comment.type === "Line" &&
                TRIPLE_SLASH_REFERENCE_PATTERN.test(comment.value)
              ) {
                continue;
              }
              if (THIRD_PARTY_ATTRIBUTION_PATTERN.test(comment.value)) {
                continue;
              }
              if (isExportedApiJsdoc(comment, sourceCode)) {
                continue;
              }
              context.report({ loc: comment.loc, messageId: "forbidden" });
            }
          },
        };
      },
    },
  },
};

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import ts from "typescript";
import {
  SUPPRESSION_COMMENT_PATTERN,
  isAllowedSuppressionComment,
} from "./eslintHygienePlugin.mjs";

const SCANNED_DIRS = ["src", "test", "tools"];
const ROOT_FILES = ["esbuild.mjs", "eslint.config.mjs"];
const SCANNED_EXTS = new Set([".ts", ".mts", ".js", ".mjs"]);

function collectFiles(rootDir) {
  const files = [];
  for (const name of ROOT_FILES) {
    files.push(path.join(rootDir, name));
  }
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") walk(full);
      } else if (entry.isFile() && SCANNED_EXTS.has(path.extname(entry.name))) {
        files.push(full);
      }
    }
  };
  for (const dir of SCANNED_DIRS) {
    walk(path.join(rootDir, dir));
  }
  return files.sort();
}

export function findDisallowedSuppressions(filePath, source) {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard);
  const violations = [];
  const seen = new Set();
  const visit = (node) => {
    if (node.getChildCount(sourceFile) === 0) {
      const end = node.getStart(sourceFile);
      if (end > node.pos) {
        scanner.setText(source, node.pos, end - node.pos);
        for (
          let token = scanner.scan();
          token !== ts.SyntaxKind.EndOfFileToken;
          token = scanner.scan()
        ) {
          if (
            token === ts.SyntaxKind.SingleLineCommentTrivia ||
            token === ts.SyntaxKind.MultiLineCommentTrivia
          ) {
            const pos = scanner.getTokenStart();
            if (seen.has(pos)) continue;
            seen.add(pos);
            const raw = scanner.getTokenText();
            const body =
              token === ts.SyntaxKind.SingleLineCommentTrivia ? raw.slice(2) : raw.slice(2, -2);
            if (SUPPRESSION_COMMENT_PATTERN.test(body) && !isAllowedSuppressionComment(body)) {
              const line = sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
              violations.push({ line, text: raw.trim() });
            }
          }
        }
      }
      return;
    }
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rootDir = fileURLToPath(new URL("../", import.meta.url));
  const explicitFiles = process.argv.slice(2);
  const files = explicitFiles.length > 0 ? explicitFiles.map((f) => path.resolve(f)) : collectFiles(rootDir);
  let count = 0;
  for (const file of files) {
    const rel = path.relative(rootDir, file);
    const source = readFileSync(file, "utf8");
    for (const hit of findDisallowedSuppressions(file, source)) {
      console.error(
        `${rel}:${hit.line}: Disallowed suppression comment (${hit.text}). Use \`eslint-disable-next-line <rule> -- <reason>\` or \`@ts-expect-error -- <reason>\` for non-safety checks.`,
      );
      count += 1;
    }
  }
  if (count > 0) process.exit(1);
}

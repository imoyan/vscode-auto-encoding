import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function normalizeFileFsPath(value: string): string {
  return /^[A-Z]:[\\/]/.test(value) ? `${value.slice(0, 1).toLowerCase()}${value.slice(1)}` : value;
}

export class Uri {
  public readonly path: string;
  public constructor(
    public readonly fsPath: string,
    public readonly scheme = "file",
    public readonly query = "",
    public readonly fragment = "",
  ) {
    this.path = fsPath;
  }
  public static file(value: string): Uri { return new Uri(normalizeFileFsPath(value), "file"); }
  public static joinPath(base: Uri, ...parts: string[]): Uri {
    const joined = path.join(base.fsPath, ...parts);
    return new Uri(base.scheme === "file" ? normalizeFileFsPath(joined) : joined, base.scheme, base.query, base.fragment);
  }
  public static parse(value: string): Uri {
    const parsed = new URL(value);
    const scheme = parsed.protocol.replace(/:$/, "");
    const targetPath = scheme === "file" ? normalizeFileFsPath(fileURLToPath(parsed)) : parsed.pathname;
    return new Uri(targetPath, scheme, parsed.search.replace(/^\?/, ""), parsed.hash.replace(/^#/, ""));
  }
  public with(change: { path?: string; scheme?: string; query?: string; fragment?: string }): Uri {
    return new Uri(change.path ?? this.fsPath, change.scheme ?? this.scheme, change.query ?? this.query, change.fragment ?? this.fragment);
  }
  public toString(): string {
    return this.scheme === "file"
      ? pathToFileURL(this.fsPath).href
      : `${this.scheme}://${this.path}${this.query ? `?${this.query}` : ""}`;
  }
}

export class TabInputTextDiff {
  public constructor(
    public readonly original: Uri,
    public readonly modified: Uri,
  ) {}
}

export class Diagnostic {
  public source?: string;
  public code?: string;
  public constructor(
    public readonly range: unknown,
    public readonly message: string,
    public readonly severity: number,
  ) {}
}

export interface MockDoc {
  uri: Uri;
  fileName: string;
  languageId: string;
  encoding: string;
  version: number;
  isDirty: boolean;
  isClosed: boolean;
  lineCount: number;
  getText(): string;
  lineAt(): { range: { end: number } };
  offsetAt(position: number): number;
}

export function languageIdForPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".bat" || ext === ".cmd") return "bat";
  if (ext === ".md") return "markdown";
  if (ext === ".java") return "java";
  return "plaintext";
}

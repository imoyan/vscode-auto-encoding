import * as vscode from "vscode";
import { setTimeout, clearTimeout } from "node:timers";

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 32;
const LIFETIME = 30 * 60 * 1000;

interface Entry {
  readonly file: string;
  bytes: Uint8Array;
  readonly time: number;
  readonly expiry: NodeJS.Timeout;
}

const entries = new Set<Entry>();
let total = 0;

function remove(entry: Entry): void {
  if (!entries.delete(entry)) return;
  clearTimeout(entry.expiry);
  total -= entry.bytes.length;
  entry.bytes = new Uint8Array();
}

export function clearSnapshotHistory(): void {
  for (const entry of entries) remove(entry);
}

function enabled(uri: vscode.Uri): boolean {
  return uri.scheme === "file" && !uri.authority && vscode.workspace.isTrusted &&
    !!vscode.workspace.getWorkspaceFolder(uri) &&
    vscode.workspace.getConfiguration("autoEncoding").get<boolean>("rememberSnapshotBytes") === true;
}

export function rememberSnapshot(uri: vscode.Uri, bytes: Uint8Array): void {
  if (!bytes.length || bytes.length > MAX_BYTES || !enabled(uri)) return;
  if (!new TextDecoder().decode(bytes).includes("\uFFFD")) return;
  const file = uri.toString();
  const buffer = Buffer.from(bytes);
  for (const entry of entries) {
    if (entry.file === file && buffer.equals(entry.bytes)) remove(entry);
  }
  for (const entry of entries) {
    if (entries.size < MAX_ENTRIES && total + buffer.length <= MAX_BYTES) break;
    remove(entry);
  }
  const expiry = setTimeout(() => remove(entry), LIFETIME);
  expiry.unref();
  const entry = { file, bytes: buffer, time: Date.now(), expiry };
  entries.add(entry);
  total += buffer.length;
}

export function readRememberedCopy(uri: vscode.Uri, entry: Entry): Uint8Array {
  if (!entries.has(entry) || !enabled(uri) || uri.toString() !== entry.file ||
      Date.now() - entry.time >= LIFETIME) throw new Error();
  return entry.bytes;
}

export function rememberedCopies(uri: vscode.Uri, limit: number): readonly Entry[] {
  if (!enabled(uri)) return [];
  const file = uri.toString();
  return [...entries].reverse().filter((entry) =>
    entry.file === file && entry.bytes.length <= limit && Date.now() - entry.time < LIFETIME,
  );
}

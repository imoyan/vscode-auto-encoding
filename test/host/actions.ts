import assert from "node:assert/strict";
import * as vscode from "vscode";

export const command = (name: string, ...args: unknown[]) =>
  vscode.commands.executeCommand(`autoEncoding.${name}`, ...args);

export async function waitFor(condition: () => boolean, message: () => string): Promise<void> {
  const deadline = Date.now() + 15000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message());
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function withObservedFileChange(
  uri: vscode.Uri | readonly vscode.Uri[],
  action: () => PromiseLike<unknown>,
): Promise<void> {
  const expected = new Set(
    (Array.isArray(uri) ? uri : [uri]).map((entry: vscode.Uri) => entry.toString()),
  );
  const pending = new Set(expected);
  const watcher = vscode.workspace.createFileSystemWatcher("**/*");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let accept: (() => void) | undefined;
  const event = new Promise<void>((resolve, reject) => {
    accept = resolve;
    timer = setTimeout(
      () => reject(new Error(`Missing file event: ${[...pending].join(", ")}`)),
      15000,
    );
  });
  const observe = (changed: vscode.Uri): void => {
    if (!expected.has(changed.toString())) return;
    pending.delete(changed.toString());
    clearTimeout(quietTimer);
    if (!pending.size) quietTimer = setTimeout(() => accept?.(), 250);
  };
  const listeners = [watcher.onDidCreate(observe), watcher.onDidChange(observe)];
  try {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await action();
    await event;
  } finally {
    clearTimeout(timer);
    clearTimeout(quietTimer);
    listeners.forEach((listener) => listener.dispose());
    watcher.dispose();
  }
}

export async function writeObserved(uri: vscode.Uri, bytes: Uint8Array): Promise<void> {
  try {
    await withObservedFileChange(uri, () => vscode.workspace.fs.writeFile(uri, bytes));
  } catch {
    // Retry once if macOS FSEvents missed the initial event on a newly created directory.
    await withObservedFileChange(uri, () => vscode.workspace.fs.writeFile(uri, bytes));
  }
}

export const documentOf = (uri: vscode.Uri): vscode.TextDocument | undefined =>
  vscode.workspace.textDocuments.find((entry) => entry.uri.toString() === uri.toString());

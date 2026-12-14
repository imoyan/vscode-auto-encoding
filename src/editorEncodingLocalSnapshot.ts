import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { extractNonAsciiPreview } from "./candidatePreview.js";
import { createWorkspaceCodec } from "./conversionResources.js";
import { probeEncoding } from "./encodingProbe.js";
import { readRememberedCopy, rememberedCopies } from "./editorEncodingHistory.js";
import { type ComparisonInput, findDocument, maxResourceBytes } from "./editorEncodingState.js";
import { t } from "./l10n.js";
import { encodingInfo } from "./rules.js";
import { readStableResource } from "./stableResourceRead.js";
import { getAutoDetectEncodings, resolveRule } from "./workspaceRules.js";

type Selection = Pick<typeof vscode.window, "showQuickPick" | "showOpenDialog">;

interface LocalTarget {
  readonly snapshot: vscode.TextDocument;
  readonly working?: vscode.Uri;
}

interface CopyChoice extends vscode.QuickPickItem {
  readonly load: () => Promise<Uint8Array | undefined>;
}

function isAgent(uri: vscode.Uri): boolean {
  return uri.scheme === "chat-editing-snapshot-text-model" ||
    (uri.scheme === "vscode-agent-host" && uri.authority === "local");
}

export function localTarget(document: vscode.TextDocument, comparison?: ComparisonInput): LocalTarget | undefined {
  if (!vscode.workspace.isTrusted) return undefined;
  if (comparison && isAgent(comparison.original) && comparison.modified.scheme === "file") {
    const working = comparison.modified;
    if (working.authority || !vscode.workspace.getWorkspaceFolder(working)) return undefined;
    const snapshot = findDocument(comparison.original);
    if (snapshot && !snapshot.isClosed) return { snapshot, working };
  }
  if (isAgent(document.uri) && !document.isClosed) return { snapshot: document };
  return undefined;
}

export function localChoice() {
  return {
    action: "localSnapshot" as const,
    label: t("$(history) Preview Snapshot from a Local Copy"),
    detail: t("Choose a remembered version, an open Local History entry or a backup. No Git required."),
  };
}

function normalized(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

async function chooseCopy(target: LocalTarget, limit: number, expected: string, selection: Selection): Promise<Uint8Array | undefined> {
  const choices: CopyChoice[] = [];
  const working = target.working;
  if (working && working.path === target.snapshot.uri.path) {
    for (const entry of rememberedCopies(working, limit)) {
      if (normalized(new TextDecoder().decode(entry.bytes)) !== expected) continue;
      choices.push({
        label: t("Remembered at {0}", new Date(entry.time).toLocaleTimeString()),
        description: t("{0} bytes", entry.bytes.length),
        load: async () => readRememberedCopy(working, entry),
      });
    }
    for (const doc of vscode.workspace.textDocuments) {
      const uri = doc.uri;
      if (uri.scheme !== "vscode-local-history" || uri.authority || uri.path !== working.path || doc.isClosed) continue;
      choices.push({
        label: t("Open Local History entry {0}", choices.length + 1),
        description: doc.fileName,
        load: async () => {
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.type !== vscode.FileType.File || stat.size > limit || doc.isClosed) throw new Error();
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (bytes.length > limit || doc.isClosed) throw new Error();
          return bytes;
        },
      });
    }
  }
  choices.push({
    label: t("Select a local backup file…"),
    load: async () => {
      const selected = await selection.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
        title: t("Choose a copy of the file before editing"),
      });
      const uri = selected?.[0];
      if (!uri) return undefined;
      if (uri.scheme !== "file" || uri.authority) throw new Error();
      const read = await readStableResource(uri, limit, () => !!findDocument(uri)?.isDirty);
      if (!read) throw new Error();
      return read.bytes;
    },
  });
  const choice = await selection.showQuickPick(choices, { title: t("Select a candidate for the snapshot") });
  return choice?.load();
}

async function chooseDecoding(bytes: Uint8Array, selection: Selection, working?: vscode.Uri): Promise<string | undefined> {
  const rule = working && resolveRule(working)?.rule.encoding;
  const encodings = new Set([...(working ? getAutoDetectEncodings(working) : []), "shiftjis", "eucjp"]);
  if (rule) encodings.add(rule);
  const codec = createWorkspaceCodec();
  const choices = [];
  for (const encoding of encodings) {
    const probe = await probeEncoding(bytes, encoding, codec, () => false, true);
    if (probe.kind !== "valid" || probe.hasReplacementCharacter) continue;
    const text = await codec.decode(bytes, encoding);
    choices.push({
      label: encodingInfo(encoding).label,
      description: rule === encoding ? t("Current rule") : undefined,
      detail: extractNonAsciiPreview(text),
      encoding,
    });
  }
  if (!choices.length) throw new Error();
  choices.sort((a, b) => Number(b.encoding === rule) - Number(a.encoding === rule));
  const choice = await selection.showQuickPick(choices, {
    title: t("Confirm the candidate text and encoding"),
    placeHolder: t("Different originals can produce identical garbled text. Check the preview before opening."),
  });
  return choice && codec.decode(bytes, choice.encoding);
}

let previewing = false;

async function displayCandidate(text: string, working?: vscode.Uri): Promise<void> {
  const uri = vscode.Uri.from({ scheme: "auto-encoding-preview", path: `/${randomUUID()}.txt` });
  const provider = vscode.workspace.registerTextDocumentContentProvider(uri.scheme, {
    provideTextDocumentContent: (request) => request.toString() === uri.toString() ? text : undefined,
  });
  try {
    const preview = await vscode.workspace.openTextDocument(uri);
    if (working) {
      await vscode.commands.executeCommand("vscode.diff", uri, working,
        t("Snapshot candidate vs Working File"), { preview: false });
    } else {
      await vscode.window.showTextDocument(preview, { preview: false });
    }
  } finally {
    provider.dispose();
  }
}

export async function previewLocalSnapshot(target: LocalTarget, selection: Selection = vscode.window): Promise<void> {
  if (previewing || !vscode.workspace.isTrusted) return;
  previewing = true;
  try {
    const { snapshot, working } = target;
    const version = snapshot.version;
    const limit = maxResourceBytes(working ?? snapshot.uri);
    const original = snapshot.getText();
    if (snapshot.isClosed || original.length > limit) throw new Error();
    const expected = normalized(original);
    const bytes = await chooseCopy(target, limit, expected, selection);
    if (!bytes) return;
    if (normalized(new TextDecoder().decode(bytes)) !== expected) {
      void vscode.window.showInformationMessage(t("The selected copy does not match the displayed snapshot. No comparison was opened."));
      return;
    }
    const text = await chooseDecoding(bytes, selection, working);
    if (text === undefined) return;
    if (snapshot.isClosed || snapshot.version !== version || !vscode.workspace.isTrusted ||
        (working && !vscode.workspace.getWorkspaceFolder(working))) throw new Error();
    await displayCandidate(text, working);
  } catch {
    void vscode.window.showInformationMessage(t("Could not verify the copy or its encoding. Choose a readable backup within the file size limit."));
  } finally {
    previewing = false;
  }
}

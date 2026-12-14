import * as path from "node:path";
import { URLSearchParams } from "node:url";
import * as vscode from "vscode";
import { classifySide } from "./editorEncodingComparison.js";
import { type ComparisonInput, findDocument, sameEncoding } from "./editorEncodingState.js";
import { t } from "./l10n.js";
import { isReopenableEncoding } from "./rules.js";

interface GitApi {
  getRepository(uri: vscode.Uri): {
    rootUri: vscode.Uri;
    state: { HEAD?: { commit?: string } };
  } | null;
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

interface Revision {
  readonly file: vscode.Uri;
  readonly sha: string;
  readonly relative: string;
}

type Source = { kind: "revision"; revision: Revision } | { kind: "working"; uri: vscode.Uri };
export type SnapshotPlan =
  | { kind: "exact"; original: Source; modified?: Source }
  | { kind: "head"; file: vscode.Uri };

function isCommit(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value);
}

function objectFromJson(text: string): Record<string, unknown> | undefined {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function source(uri: vscode.Uri): Source | undefined {
  if (uri.scheme === "file" && !uri.authority && !uri.query && !uri.fragment) {
    return { kind: "working", uri };
  }
  if (uri.scheme !== "vscode-agent-host" || uri.authority !== "local" || uri.query.length > 32768) {
    return undefined;
  }
  try {
    const values = new URLSearchParams(uri.query).getAll("_ah");
    const token = values[0];
    if (values.length !== 1 || !token || !/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
    const envelope = objectFromJson(Buffer.from(token, "base64url").toString("utf8"));
    if (envelope?.scheme !== "git-blob" || envelope.contentRef !== true ||
        typeof envelope.query !== "string" || typeof envelope.fileUri !== "string") return undefined;
    const file = vscode.Uri.parse(envelope.fileUri, true);
    if (file.scheme !== "file" || file.authority || file.query || file.fragment ||
        file.path !== uri.path || (envelope.path !== undefined && envelope.path !== uri.path)) return undefined;
    const ref = objectFromJson(envelope.query);
    if (!ref || !isCommit(ref.sha) || typeof ref.repoRelativePath !== "string") return undefined;
    return { kind: "revision", revision: { file, sha: ref.sha, relative: ref.repoRelativePath } };
  } catch {
    return undefined;
  }
}

export function snapshotPlan(document: vscode.Uri, comparison?: ComparisonInput): SnapshotPlan | undefined {
  if (!vscode.workspace.isTrusted) return undefined;
  const original = source(comparison?.original ?? document);
  if (!comparison) return original?.kind === "revision" ? { kind: "exact", original } : undefined;
  const modified = source(comparison.modified);
  if (original && modified && (original.kind === "revision" || modified.kind === "revision")) {
    return { kind: "exact", original, modified };
  }
  if (modified?.kind === "working" && ["chat-editing-snapshot-text-model", "vscode-agent-host"].includes(comparison.original.scheme)) {
    return { kind: "head", file: modified.uri };
  }
  return undefined;
}

export function snapshotChoice(plan: SnapshotPlan) {
  if (plan.kind === "head") {
    return {
      label: t("$(git-compare) Compare Working File with Git HEAD"),
      detail: t("HEAD may differ from the agent snapshot. Opens a separate diff."),
    };
  }
  return {
    label: t("$(history) Reopen Agent Snapshot from Git"),
    detail: t("Read the recorded Git revision using folder rules and encoding detection in a separate editor."),
  };
}

function repositoryFor(api: GitApi, uri: vscode.Uri) {
  if (!vscode.workspace.isTrusted || !vscode.workspace.getWorkspaceFolder(uri)) return undefined;
  const repository = api.getRepository(uri);
  if (!repository || repository.rootUri.scheme !== "file") return undefined;
  const relative = path.relative(repository.rootUri.fsPath, uri.fsPath).split(path.sep).join("/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return undefined;
  return { repository, relative };
}

function gitUri(api: GitApi, revision: Revision): vscode.Uri | undefined {
  const resolved = repositoryFor(api, revision.file);
  if (!resolved || revision.relative !== resolved.relative) return undefined;
  return api.toGitUri(revision.file, revision.sha);
}

async function openSide(uri: vscode.Uri): Promise<boolean> {
  const doc = findDocument(uri);
  if (doc?.isDirty) return uri.scheme === "file";
  const side = await classifySide(uri, undefined, { requireBytes: true });
  const encoding = side.ascii ? (side.encoding ?? "utf8") : side.encoding;
  if (!encoding || !isReopenableEncoding(encoding)) return uri.scheme === "file" && !!doc;
  if (doc && !doc.isClosed && sameEncoding(doc.encoding, encoding)) return true;
  if (findDocument(uri)?.isDirty) return false;
  const opened = await vscode.workspace.openTextDocument(uri, { encoding });
  return !opened.isClosed && sameEncoding(opened.encoding, encoding);
}

function resolveSource(api: GitApi, side: Source): vscode.Uri | undefined {
  if (side.kind === "revision") return gitUri(api, side.revision);
  return vscode.workspace.getWorkspaceFolder(side.uri) ? side.uri : undefined;
}

async function displaySnapshot(plan: SnapshotPlan): Promise<boolean> {
  const git = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>("vscode.git");
  if (!git || !vscode.workspace.isTrusted) return false;
  const api = (await git.activate()).getAPI(1);
  let left: vscode.Uri | undefined;
  let right: vscode.Uri | undefined;
  if (plan.kind === "head") {
    const commit = repositoryFor(api, plan.file)?.repository.state.HEAD?.commit;
    if (!isCommit(commit)) return false;
    left = api.toGitUri(plan.file, commit);
    right = plan.file;
  } else {
    left = resolveSource(api, plan.original);
    if (plan.modified) {
      right = resolveSource(api, plan.modified);
      if (!right) return false;
    }
  }
  if (!left || !await openSide(left)) return false;
  if (!right) {
    await vscode.window.showTextDocument(left, { preview: false });
    return true;
  }
  if (!await openSide(right)) return false;
  const name = path.basename(right.fsPath);
  const title = plan.kind === "head"
    ? t("{0} — Git HEAD vs Working File", name)
    : t("{0} — Agent Snapshot from Git", name);
  await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: false });
  return true;
}

export async function openSnapshot(plan: SnapshotPlan): Promise<void> {
  try {
    if (await displaySnapshot(plan)) return;
  } catch {}
  void vscode.window.showInformationMessage(
    t("Could not read the requested Git version and encoding. Check the local repository and folder encoding rule."),
  );
}

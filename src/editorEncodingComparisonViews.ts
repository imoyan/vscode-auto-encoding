import * as vscode from "vscode";
import { t } from "./l10n.js";
import { encodingInfo } from "./rules.js";
import { fileUriForResource } from "./workspaceRules.js";
import {
  type ActiveComparison,
  type ComparisonInput,
  findDocument,
  isUriLike,
} from "./editorEncodingState.js";

export const MAX_MULTI_DIFF_ENTRIES = 64;
const MAX_MULTI_DIFF_SCAN = 4096;

export function sameComparison(left: ComparisonInput, right: ComparisonInput): boolean {
  return (
    left.original.toString() === right.original.toString() &&
    left.modified.toString() === right.modified.toString()
  );
}

function extractMultiDiffInputs(input: unknown): readonly ComparisonInput[] | undefined {
  if (!input || typeof input !== "object" || !("textDiffs" in input)) return undefined;
  const raw = (input as { textDiffs?: unknown }).textDiffs;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const diffs: ComparisonInput[] = [];
  for (const entry of raw) {
    if (diffs.length >= MAX_MULTI_DIFF_SCAN) break;
    if (
      entry &&
      typeof entry === "object" &&
      isUriLike((entry as { original?: unknown }).original) &&
      isUriLike((entry as { modified?: unknown }).modified)
    ) {
      diffs.push({
        original: (entry as { original: vscode.Uri }).original,
        modified: (entry as { modified: vscode.Uri }).modified,
      });
    }
  }
  return diffs.length > 0 ? diffs : undefined;
}

const IGNORED_EMBEDDED_SCHEMES = new Set([
  "untitled",
  "output",
  "vscode-scm",
  "chatSessionInput",
  "debug",
  "search-editor",
  "vscode-userdata",
  "vscode-terminal",
]);

function isPlainTextTab(tab: vscode.Tab | undefined): boolean {
  const input = tab?.input;
  if (!input) return false;
  if (vscode.TabInputText && input instanceof vscode.TabInputText) {
    return true;
  }
  return (
    typeof input === "object" &&
    "uri" in input &&
    !("original" in input) &&
    !("textDiffs" in input)
  );
}

function isActiveTabPlainTextFor(tab: vscode.Tab | undefined, activeUri: string | undefined): boolean {
  if (!tab || !activeUri) return false;
  const input = tab.input;
  if (vscode.TabInputText && input instanceof vscode.TabInputText) {
    return input.uri.toString() === activeUri;
  }
  if (isPlainTextTab(tab)) {
    const candidate = (input as { uri?: vscode.Uri }).uri;
    return candidate?.toString() === activeUri;
  }
  return false;
}

function candidateActiveTabs(): readonly vscode.Tab[] {
  const tabs: vscode.Tab[] = [];
  const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
  if (activeTab) tabs.push(activeTab);
  for (const group of vscode.window.tabGroups?.all ?? []) {
    if (group.activeTab && group.activeTab !== activeTab) {
      tabs.push(group.activeTab);
    }
  }
  return tabs;
}

function multiDiffComparisonsForTab(tab: vscode.Tab | undefined): readonly ActiveComparison[] {
  const diffs = extractMultiDiffInputs(tab?.input);
  if (!diffs) return [];
  return diffs.map((diff) => ({
    original: diff.original,
    modified: diff.modified,
    multiDiff: true,
  }));
}

function isEmbeddedContainerTab(tab: vscode.Tab | undefined): boolean {
  if (!tab) return true;
  const input = tab.input;
  if (input === undefined) return true;
  const tabInputChat = (vscode as { TabInputChat?: new (...args: never[]) => unknown }).TabInputChat;
  return typeof tabInputChat === "function" && input instanceof tabInputChat;
}

function collectKnownTabUris(): Set<string> {
  const owned = new Set<string>();
  const activeTab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
  const groups = vscode.window.tabGroups?.all ?? (activeTab ? [{ activeTab }] : []);
  for (const group of groups) {
    const tab = group.activeTab;
    const input = tab?.input;
    if (!input) continue;
    if (vscode.TabInputText && input instanceof vscode.TabInputText) {
      owned.add(input.uri.toString());
    } else if (isPlainTextTab(tab)) {
      const candidate = (input as { uri?: vscode.Uri }).uri;
      if (candidate) owned.add(candidate.toString());
    } else if (vscode.TabInputTextDiff && input instanceof vscode.TabInputTextDiff) {
      owned.add(input.original.toString());
      owned.add(input.modified.toString());
    } else {
      for (const diff of extractMultiDiffInputs(input) ?? []) {
        owned.add(diff.original.toString());
        owned.add(diff.modified.toString());
      }
    }
  }
  return owned;
}

export function visibleEmbeddedComparisons(
  hintUris: readonly vscode.Uri[] = [],
): readonly ActiveComparison[] {
  const knownTabUris = collectKnownTabUris();
  const visibleEditors = vscode.window.visibleTextEditors ?? [];
  const visibleFileByKey = new Map<string, vscode.Uri>();
  for (const editor of visibleEditors) {
    const uri = editor.document.uri;
    if (uri.scheme === "file") {
      visibleFileByKey.set(uri.toString(), uri);
    }
  }

  interface Bucket {
    fileUri?: vscode.Uri;
    readonly gitUris: vscode.Uri[];
    readonly virtualUris: vscode.Uri[];
  }
  const buckets = new Map<string, Bucket>();
  const ensureBucket = (key: string): Bucket => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { gitUris: [], virtualUris: [] };
      buckets.set(key, bucket);
    }
    return bucket;
  };
  const pushUnique = (list: vscode.Uri[], uri: vscode.Uri): void => {
    const uriKey = uri.toString();
    if (!list.some((entry) => entry.toString() === uriKey)) {
      list.push(uri);
    }
  };

  for (const editor of visibleEditors) {
    const uri = editor.document.uri;
    if (uri.scheme === "file" || knownTabUris.has(uri.toString())) continue;
    if (uri.scheme === "git") {
      const target = fileUriForResource(uri);
      const bucket = ensureBucket(target.toString());
      if (!bucket.fileUri) bucket.fileUri = visibleFileByKey.get(target.toString());
      pushUnique(bucket.gitUris, uri);
      continue;
    }
    if (IGNORED_EMBEDDED_SCHEMES.has(uri.scheme) || uri.path.length === 0) continue;
    const candidatePath = uri.fsPath || uri.path;
    if (!candidatePath || typeof vscode.Uri?.file !== "function") continue;
    const matchedFile = visibleFileByKey.get(vscode.Uri.file(candidatePath).toString());
    if (matchedFile) {
      const bucket = ensureBucket(matchedFile.toString());
      bucket.fileUri = matchedFile;
      pushUnique(bucket.virtualUris, uri);
    }
  }

  const comparisons: ActiveComparison[] = [];
  const seenPairs = new Set<string>();
  const seenUris = new Set<string>();
  const pushPair = (original: vscode.Uri, modified: vscode.Uri): void => {
    if (comparisons.length >= MAX_MULTI_DIFF_ENTRIES) return;
    const pairKey = `${original.toString()}::${modified.toString()}`;
    if (seenPairs.has(pairKey)) return;
    seenPairs.add(pairKey);
    seenUris.add(original.toString());
    seenUris.add(modified.toString());
    comparisons.push({ original, modified, multiDiff: true });
  };

  for (const bucket of buckets.values()) {
    if (bucket.gitUris.length >= 2) {
      const [firstGit, secondGit] = bucket.gitUris;
      if (firstGit && secondGit) {
        pushPair(firstGit, secondGit);
      }
    } else if (bucket.gitUris.length === 1 && bucket.fileUri) {
      const [gitUri] = bucket.gitUris;
      if (gitUri) {
        pushPair(gitUri, bucket.fileUri);
      }
    } else if (bucket.virtualUris.length > 0 && bucket.fileUri) {
      const [firstVirtual] = bucket.virtualUris;
      if (firstVirtual) {
        pushPair(firstVirtual, bucket.fileUri);
      }
    }
  }

  for (const hintUri of hintUris) {
    if (hintUri.scheme !== "git") continue;
    const hintKey = hintUri.toString();
    if (seenUris.has(hintKey)) continue;
    const target = fileUriForResource(hintUri);
    const bucket = buckets.get(target.toString());
    const otherGit = bucket?.gitUris.find((entry) => entry.toString() !== hintKey);
    if (otherGit && !bucket?.fileUri) {
      pushPair(otherGit, hintUri);
    } else {
      pushPair(hintUri, bucket?.fileUri ?? visibleFileByKey.get(target.toString()) ?? target);
    }
  }

  return comparisons;
}

export function loadedMultiDiffComparisons(
  multiDiffs: readonly ActiveComparison[],
  active?: ComparisonInput,
): readonly ActiveComparison[] {
  const visibleUris = new Set(
    (vscode.window.visibleTextEditors ?? []).map((editor) => editor.document.uri.toString()),
  );
  const loaded: ActiveComparison[] = [];
  for (const entry of multiDiffs) {
    if (!findDocument(entry.original) && !findDocument(entry.modified)) continue;
    loaded.push(entry);
  }
  if (loaded.length <= MAX_MULTI_DIFF_ENTRIES) {
    return loaded;
  }
  const rank = (entry: ActiveComparison): number => {
    if (active && sameComparison(entry, active)) return 0;
    if (visibleUris.has(entry.original.toString()) || visibleUris.has(entry.modified.toString())) {
      return 1;
    }
    return 2;
  };
  return [...loaded].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_MULTI_DIFF_ENTRIES);
}

export function activeMultiDiffComparisons(): readonly ActiveComparison[] {
  const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
  const tabs = candidateActiveTabs();
  if (activeUri) {
    if (isActiveTabPlainTextFor(tabs[0], activeUri)) {
      return [];
    }
    for (const tab of tabs) {
      const input = tab.input;
      if (vscode.TabInputTextDiff && input instanceof vscode.TabInputTextDiff) {
        if (input.original.toString() === activeUri || input.modified.toString() === activeUri) {
          return [];
        }
      }
      const diffs = multiDiffComparisonsForTab(tab);
      if (
        diffs.some(
          (diff) => diff.original.toString() === activeUri || diff.modified.toString() === activeUri,
        )
      ) {
        return diffs;
      }
    }
    const embedded = visibleEmbeddedComparisons();
    if (
      embedded.some(
        (diff) => diff.original.toString() === activeUri || diff.modified.toString() === activeUri,
      )
    ) {
      return embedded;
    }
  }
  const primaryTab = tabs[0];
  const primaryInput = primaryTab?.input;
  if (primaryTab && vscode.TabInputTextDiff && primaryInput instanceof vscode.TabInputTextDiff) {
    return [];
  }
  const tabMultiDiffs = multiDiffComparisonsForTab(primaryTab);
  if (tabMultiDiffs.length > 0) {
    return tabMultiDiffs;
  }
  if (!isEmbeddedContainerTab(primaryTab)) {
    return [];
  }
  return visibleEmbeddedComparisons();
}

export function activeComparison(): ActiveComparison | undefined {
  const activeDoc = vscode.window.activeTextEditor?.document;
  const activeUri = activeDoc?.uri.toString();
  const tabs = candidateActiveTabs();
  if (activeUri) {
    if (isActiveTabPlainTextFor(tabs[0], activeUri)) return undefined;
    for (const tab of tabs) {
      const input = tab.input;
      if (vscode.TabInputTextDiff && input instanceof vscode.TabInputTextDiff) {
        if (input.original.toString() === activeUri || input.modified.toString() === activeUri) {
          return {
            original: input.original,
            modified: input.modified,
          };
        }
      }
      const multiDiffs = multiDiffComparisonsForTab(tab);
      const focused = multiDiffs.find(
        (diff) => diff.original.toString() === activeUri || diff.modified.toString() === activeUri,
      );
      if (focused) return focused;
    }
    const embedded = visibleEmbeddedComparisons();
    const focusedEmbedded = embedded.find(
      (diff) => diff.original.toString() === activeUri || diff.modified.toString() === activeUri,
    );
    if (focusedEmbedded) return focusedEmbedded;
    if (activeDoc?.uri.scheme === "git" && isEmbeddedContainerTab(tabs[0])) {
      return undefined;
    }
  }
  const primaryTab = tabs[0];
  const primaryInput = primaryTab?.input;
  if (primaryTab && vscode.TabInputTextDiff && primaryInput instanceof vscode.TabInputTextDiff) {
    return {
      original: primaryInput.original,
      modified: primaryInput.modified,
    };
  }
  const multiDiffs = activeMultiDiffComparisons();
  if (multiDiffs.length === 0) return undefined;
  const visibleUris = new Set(
    (vscode.window.visibleTextEditors ?? []).map((editor) => editor.document.uri.toString()),
  );
  const visible = multiDiffs.find(
    (diff) => visibleUris.has(diff.original.toString()) || visibleUris.has(diff.modified.toString()),
  );
  if (visible) return visible;
  const loaded = multiDiffs.find((diff) =>
    Boolean(findDocument(diff.modified) ?? findDocument(diff.original)),
  );
  return loaded ?? multiDiffs[0];
}

export function activeComparisonDocument(): vscode.TextDocument | undefined {
  const comparison = activeComparison();
  if (!comparison) return undefined;
  return findDocument(comparison.modified) ?? findDocument(comparison.original);
}

export function activeComparisonDocuments(): readonly vscode.TextDocument[] {
  const multiDiffs = activeMultiDiffComparisons();
  const comparisons =
    multiDiffs.length > 0 ? loadedMultiDiffComparisons(multiDiffs, activeComparison()) : (() => {
      const active = activeComparison();
      return active ? [active] : [];
    })();
  const seen = new Set<string>();
  const docs: vscode.TextDocument[] = [];
  for (const comparison of comparisons) {
    for (const uri of [comparison.original, comparison.modified]) {
      const doc = findDocument(uri);
      if (!doc) continue;
      const key = doc.uri.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      docs.push(doc);
    }
  }
  return docs;
}

export function isInActiveComparison(document: vscode.TextDocument): boolean {
  const multiDiffs = activeMultiDiffComparisons();
  if (multiDiffs.length > 0) {
    return multiDiffs.some((comparison) => involves(comparison, document));
  }
  const comparison = activeComparison();
  return Boolean(comparison && involves(comparison, document));
}

export function activeSingleGit(): vscode.Uri | undefined {
  if (activeComparison()) return undefined;
  const tab = vscode.window.tabGroups?.activeTabGroup?.activeTab;
  if (tab && tab.input !== undefined) {
    const input = tab.input;
    if (vscode.TabInputText && input instanceof vscode.TabInputText) {
      return input.uri.scheme === "git" ? input.uri : undefined;
    }
    if (isPlainTextTab(tab)) {
      const candidate = (input as { uri?: vscode.Uri }).uri;
      return candidate?.scheme === "git" ? candidate : undefined;
    }
    if (!isEmbeddedContainerTab(tab)) {
      return undefined;
    }
  }
  const active = vscode.window.activeTextEditor?.document;
  return active?.uri.scheme === "git" ? active.uri : undefined;
}

export function involves(comparison: ComparisonInput, document: vscode.TextDocument): boolean {
  return [comparison.original, comparison.modified].some(
    (uri) => uri.toString() === document.uri.toString(),
  );
}

function comparisonEncoding(uri: vscode.Uri): string {
  const document = findDocument(uri);
  return document ? encodingInfo(document.encoding).label : t("Loading...");
}

export function comparisonLabel(input: ComparisonInput): string {
  const leftSide =
    input.original.scheme === "git"
      ? t("Git")
      : input.original.scheme === "file"
        ? t("Original")
        : t("Original (Virtual)");
  const rightSide =
    input.modified.scheme === "git"
      ? t("Git")
      : input.modified.scheme === "file"
        ? t("Working")
        : t("Modified (Virtual)");
  return t(
    "Left ({0}): {1} / Right ({2}): {3}",
    leftSide,
    comparisonEncoding(input.original),
    rightSide,
    comparisonEncoding(input.modified),
  );
}

export function sideName(input: ComparisonInput, side: "original" | "modified"): string {
  if (side === "original") {
    if (input.original.scheme === "git") return t("Left side (Git)");
    if (input.original.scheme === "file") return t("Left side (Original)");
    return t("Left side (Original, Virtual)");
  }
  if (input.modified.scheme === "git") return t("Right side (Git)");
  if (input.modified.scheme === "file") return t("Right side (Working)");
  return t("Right side (Modified, Virtual)");
}

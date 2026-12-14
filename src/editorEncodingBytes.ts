import { rememberSnapshot } from "./editorEncodingHistory.js";
import * as vscode from "vscode";
import { rankDecodedCandidates } from "./candidatePreview.js";
import { classifyEncoding, isAsciiCompatibleEncoding } from "./scanCore.js";
import { createWorkspaceCodec } from "./conversionResources.js";
import {
  readStableResource,
  resourceStillMatchesRead,
  statResourceVersion,
  statTokenFromStableRead,
} from "./stableResourceRead.js";
import { isReopenableEncoding } from "./rules.js";
import { getAutoDetectEncodings, fileUriForResource } from "./workspaceRules.js";
import {
  CACHE_TTL_MS,
  type InspectedBytes,
  type ResourceBytes,
  byteClassificationCache,
  countReplacementCharacters,
  findDocument,
  maxResourceBytes,
  setBounded,
} from "./editorEncodingState.js";

export async function readResourceBytes(
  uri: vscode.Uri,
  maxSize: number,
  isInvalid: () => boolean = () => !!findDocument(uri)?.isDirty,
): Promise<ResourceBytes | undefined> {
  try {
    if (uri.scheme === "file") {
      if (typeof readStableResource !== "function" || typeof resourceStillMatchesRead !== "function") {
        return undefined;
      }
      const read = await readStableResource(uri, maxSize, isInvalid);
      if (!read) return undefined;
      const statToken =
        typeof statTokenFromStableRead === "function" ? statTokenFromStableRead(read) : undefined;
      return {
        bytes: read.bytes,
        fingerprint: `file:${read.localFile?.contentHash ?? `${read.mtime}:${read.size}`}`,
        statToken,
        stillCurrent: () =>
          statToken && typeof statResourceVersion === "function"
            ? statResourceVersion(uri, maxSize, isInvalid).then((current) => current === statToken)
            : resourceStillMatchesRead(uri, maxSize, read, isInvalid),
      };
    }
    if (uri.scheme === "git") {
      const fsApi = vscode.workspace.fs;
      if (!fsApi?.readFile) return undefined;
      const stat = fsApi.stat ? await fsApi.stat(uri) : undefined;
      const fileType = vscode.FileType?.File ?? 1;
      if (stat && ((stat.type !== undefined && stat.type !== fileType) || stat.size > maxSize)) {
        return undefined;
      }
      const bytes = await fsApi.readFile(uri);
      if (bytes.byteLength > maxSize) return undefined;
      const version = findDocument(uri)?.version ?? 0;
      return {
        bytes,
        fingerprint: `git:${uri.query}:${stat?.mtime ?? 0}:${bytes.byteLength}:v${version}`,
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function decodeBytes(bytes: Uint8Array, encoding: string): Promise<string | undefined> {
  const normalized = encoding.toLowerCase();
  const utf8bom = normalized === "utf8bom";
  const hasBom = utf8bom && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    return await vscode.workspace.decode(bytes.subarray(hasBom ? 3 : 0), {
      encoding: utf8bom ? "utf8" : normalized,
    });
  } catch {
    return undefined;
  }
}

async function countReplacementCharactersInBytes(bytes: Uint8Array, encoding: string): Promise<number> {
  const text = await decodeBytes(bytes, encoding);
  return text === undefined ? 1 : countReplacementCharacters(text);
}

export async function decodeCandidates(bytes: Uint8Array, candidates: readonly string[]) {
  const decoded: Array<{ readonly encoding: string; readonly text: string }> = [];
  for (const encoding of candidates) {
    const text = await decodeBytes(bytes, encoding);
    if (text !== undefined) decoded.push({ encoding, text });
  }
  return decoded;
}

async function evaluateLikelyCandidates(
  bytes: Uint8Array,
  candidates: readonly string[],
): Promise<{ likelyEncoding?: string; likelyEquivalentEncodings?: readonly string[] }> {
  if (candidates.length < 2 || typeof vscode.workspace.decode !== "function") {
    return {};
  }
  const decoded = await decodeCandidates(bytes, candidates.filter(isReopenableEncoding));
  if (decoded.length < 2) return {};
  const ranked = rankDecodedCandidates(decoded);
  if (!ranked[0]?.likely) return {};
  return {
    likelyEncoding: ranked[0].encoding,
    likelyEquivalentEncodings: ranked
      .filter((entry) => entry.equivalentToLikely)
      .map((entry) => entry.encoding.toLowerCase()),
  };
}

export async function inspectUriBytes(
  uri: vscode.Uri,
  expectedEncoding: string,
  isInvalid?: () => boolean,
): Promise<InspectedBytes | undefined> {
  if (
    typeof classifyEncoding !== "function" ||
    typeof vscode.workspace.decode !== "function" ||
    typeof vscode.workspace.encode !== "function"
  ) {
    return undefined;
  }
  const maxSize = maxResourceBytes(uri);
  const checkInvalid = isInvalid ?? (() => !!findDocument(uri)?.isDirty);
  const alternativeEncodings = getAutoDetectEncodings(fileUriForResource(uri));
  const cacheKey = `${uri.toString()}::${expectedEncoding}::${alternativeEncodings.join(",")}`;
  const now = Date.now();
  const cached = byteClassificationCache.get(cacheKey);
  if (
    cached &&
    cached.expiresAt > now &&
    cached.statToken &&
    uri.scheme === "file" &&
    typeof statResourceVersion === "function"
  ) {
    const currentStat = await statResourceVersion(uri, maxSize, checkInvalid);
    if (currentStat && currentStat === cached.statToken) {
      return cached.inspection;
    }
  }
  const read = await readResourceBytes(uri, maxSize, checkInvalid);
  if (!read) return undefined;
  if (cached && cached.fingerprint === read.fingerprint && cached.expiresAt > now) {
    if (checkInvalid()) return undefined;
    return cached.inspection;
  }
  try {
    const classification = await classifyEncoding(
      read.bytes,
      expectedEncoding,
      createWorkspaceCodec(),
      {
        allowNonCanonicalShiftJis: true,
        alternativeEncodings,
      },
    );
    const replacementCharacterCount = classification.replacementCharacterEncoding
      ? await countReplacementCharactersInBytes(read.bytes, classification.replacementCharacterEncoding)
      : undefined;
    const likelyResult =
      classification.kind === "ambiguous" && classification.candidates?.length
        ? await evaluateLikelyCandidates(read.bytes, classification.candidates)
        : {};
    if (checkInvalid() || (read.stillCurrent && !(await read.stillCurrent()))) return undefined;
    if (classification.kind !== "skip" && uri.scheme === "file" && findDocument(uri)?.isDirty === false) {
      rememberSnapshot(uri, read.bytes);
    }
    const inspection: InspectedBytes = {
      classification,
      empty: read.bytes.byteLength === 0,
      replacementCharacterCount,
      ...likelyResult,
    };
    setBounded(byteClassificationCache, cacheKey, {
      fingerprint: read.fingerprint,
      statToken: read.statToken,
      expiresAt: now + CACHE_TTL_MS,
      inspection,
    });
    return inspection;
  } catch {
    return undefined;
  }
}

export function compatibleWithAscii(encoding: string, empty: boolean): boolean {
  return empty || isAsciiCompatibleEncoding(encoding);
}

export function confirmsRule(inspected: InspectedBytes, encoding: string): boolean {
  const { classification, empty, likelyEquivalentEncodings } = inspected;
  return (
    classification.kind === "match" ||
    (classification.kind === "ascii" && compatibleWithAscii(encoding, empty)) ||
    (classification.kind === "ambiguous" && likelyEquivalentEncodings?.includes(encoding.toLowerCase()) === true)
  );
}

import * as vscode from "vscode";
import { resolveRealPathWithin, resolveStandaloneRegularFile } from "./localPathSafety.js";

export interface ConversionTarget {
  readonly uri: vscode.Uri;
  readonly writeUri: vscode.Uri;
  readonly conversionRootRealPath: string;
  readonly standalone?: boolean;
}

export async function targetPathIsCurrent(candidate: ConversionTarget): Promise<boolean> {
  if (candidate.standalone) {
    const resolved = await resolveStandaloneRegularFile(candidate.uri.fsPath);
    return (
      resolved !== undefined &&
      resolved.parentRealPath === candidate.conversionRootRealPath &&
      vscode.Uri.file(resolved.fileRealPath).toString() === candidate.writeUri.toString()
    );
  }
  const resolvedPath = await resolveRealPathWithin(
    candidate.conversionRootRealPath,
    candidate.uri.fsPath,
  );
  return (
    resolvedPath !== undefined &&
    vscode.Uri.file(resolvedPath).toString() === candidate.writeUri.toString()
  );
}

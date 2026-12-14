import { createRequire } from "node:module";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const nativeRequire = createRequire(path.join(process.cwd(), "package.json"));

export async function bundleExtension(entry: string): Promise<string> {
  const result = await build({
    stdin: { contents: entry, resolveDir: process.cwd() },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["vscode"],
  });
  const output = result.outputFiles[0];
  if (!output) throw new Error("Missing extension test bundle");
  return output.text;
}

export function loadExtension(
  source: string,
  vscode: object,
  options: {
    readonly globals?: object;
    readonly fileSystem?: object;
  } = {},
): unknown {
  const module = { exports: {} };
  runInNewContext(source, {
    module,
    exports: module.exports,
    require: (id: string) => {
      if (id === "vscode") return vscode;
      if (id === "node:fs/promises" && options.fileSystem) return options.fileSystem;
      return nativeRequire(id);
    },
    Buffer,
    process,
    console,
    TextEncoder,
    TextDecoder,
    ...options.globals,
  });
  return module.exports;
}

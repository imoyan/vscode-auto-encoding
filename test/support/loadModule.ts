import { readFileSync } from "node:fs";
import path from "node:path";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";

export function loadModule<T>(
  name: string,
  dependencies: Record<string, unknown>,
  internalCache = new Map<string, unknown>(),
): T {
  const source = readFileSync(path.join(process.cwd(), "src", name), "utf8");
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports: Record<string, unknown> = {};
  internalCache.set(name, exports);
  runInContext(
    output.outputText,
    createContext({
      exports,
      TextEncoder,
      TextDecoder,
      require: (id: string) => {
        if (id in dependencies) return dependencies[id];
        if (id === "./conversionTarget.js" || (id.startsWith("./editorEncoding") && id.endsWith(".js"))) {
          const sibling = `${id.slice(2, -3)}.ts`;
          const cached = internalCache.get(sibling);
          if (cached) return cached;
          return loadModule(sibling, dependencies, internalCache);
        }
        throw new Error(`Unexpected dependency: ${id}`);
      },
    }),
  );
  return exports as T;
}

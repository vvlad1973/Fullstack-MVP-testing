/**
 * @module tests/client-entry-graph.test
 *
 * FIX-031: what the browser has to download before the sign-in form and the learner's pages can show. The
 * graph is walked over static imports from the entry point, so one careless import of an author's
 * module into a shared component is named here with the whole chain, before anybody measures the bundle.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "client", "src");
/** Loaded on demand only. */
const ON_DEMAND = ["features/tests/editor", "features/sim-editor", "features/analytics", "pages/author"];

/** The file an import points at, or `null` for a package, a style or an asset. */
function resolveImport(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/") ? path.join(SRC, specifier.slice(2))
    : specifier.startsWith("@shared/") ? path.join(ROOT, "shared", specifier.slice(8))
      : specifier.startsWith(".") ? path.resolve(path.dirname(from), specifier) : null;
  if (!base) return null;
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]
    .find((file) => /\.tsx?$/.test(file) && fs.existsSync(file)) ?? null;
}

/** Modules the file loads together with itself: type-only imports are erased, `import()` is a separate file. */
function staticImports(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return [];
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) return [];
    } else if (statement.importClause) {
      const { isTypeOnly, name, namedBindings } = statement.importClause;
      const namedTypes = !name && namedBindings && ts.isNamedImports(namedBindings)
        && namedBindings.elements.length > 0 && namedBindings.elements.every((element) => element.isTypeOnly);
      if (isTypeOnly || namedTypes) return [];
    }
    return resolveImport(file, statement.moduleSpecifier.text) ?? [];
  });
}

/** Every module of the start file with the module that brought it in. */
function startGraph(entry: string): Map<string, string | null> {
  const cameFrom = new Map<string, string | null>([[entry, null]]);
  const queue = [entry];
  for (let file = queue.shift(); file; file = queue.shift()) {
    for (const next of staticImports(file)) {
      if (cameFrom.has(next)) continue;
      cameFrom.set(next, file);
      queue.push(next);
    }
  }
  return cameFrom;
}

describe("the start file", () => {
  const graph = startGraph(path.join(SRC, "main.tsx"));
  const chain = (file: string): string => {
    const steps: string[] = [];
    for (let step: string | null | undefined = file; step; step = graph.get(step)) steps.unshift(path.relative(SRC, step));
    return steps.join(" > ").replaceAll("\\", "/");
  };

  it("holds the sign-in form, the home page and the learner's pages", () => {
    for (const page of ["pages/login.tsx", "pages/home.tsx", "pages/learner/take-test.tsx", "pages/learner/test-list.tsx"]) {
      expect(graph.has(path.join(SRC, page)), page).toBe(true);
    }
  });

  it.each(ON_DEMAND)("does not reach %s", (folder) => {
    const inside = [...graph.keys()].filter((file) => file.startsWith(path.join(SRC, folder) + path.sep));
    expect(inside.map(chain)).toEqual([]);
  });
});

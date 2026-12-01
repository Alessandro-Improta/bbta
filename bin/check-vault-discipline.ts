#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

import * as ts from "typescript";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * AST-based vault write discipline lint (graduated from grep at M2).
 *
 * Rule: filesystem write/mkdir calls must live in src/vault/** (the accessor
 * layer or the artifact helpers). Everywhere else, source files must not call
 * known fs write functions.
 *
 * Known limitations (documented):
 * - Catches direct calls (writeFile, mkdir, ...) and member-access calls
 *   (fs.writeFile). Does NOT catch aliased imports (e.g. `import { writeFile
 *   as wf } from "node:fs/promises"; wf(...)`). The alias would need an
 *   import-binding table — out of scope at M2.
 * - Catches dynamic property access via the property name string. Does not
 *   catch indirection via helper modules that re-export the writer.
 *
 * If a write needs to live outside src/vault/**, the architectural choice is
 * to add it to the artifact helper layer at src/vault/artifacts.ts, not to
 * carve out a per-file allowlist here.
 */

const WRITE_FNS: ReadonlySet<string> = new Set([
  "writeFile",
  "writeFileSync",
  "appendFile",
  "appendFileSync",
  "createWriteStream",
  "mkdir",
  "mkdirSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "unlink",
  "unlinkSync",
]);

const ALLOWED_PREFIX = "src/vault/";

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly fn: string;
}

function visitFile(absPath: string, repoRoot: string): Violation[] {
  const violations: Violation[] = [];
  const source = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, source, ts.ScriptTarget.ESNext, true);
  const relPath = relative(repoRoot, absPath);

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      let name = "";
      if (ts.isIdentifier(expr)) {
        name = expr.text;
      } else if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
        name = expr.name.text;
      }
      if (name !== "" && WRITE_FNS.has(name)) {
        const start = node.getStart(sf);
        const { line, character } = sf.getLineAndCharacterOfPosition(start);
        violations.push({ file: relPath, line: line + 1, col: character + 1, fn: name });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}

function walkSrc(dir: string, results: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const s = statSync(full);
    if (s.isDirectory()) {
      walkSrc(full, results);
    } else if (entry.endsWith(".ts")) {
      results.push(full);
    }
  }
  return results;
}

const repoRoot = process.cwd();
const srcDir = join(repoRoot, "src");
const files = walkSrc(srcDir);
const violations: Violation[] = [];

for (const file of files) {
  const rel = relative(repoRoot, file);
  if (rel.startsWith(ALLOWED_PREFIX)) continue;
  violations.push(...visitFile(file, repoRoot));
}

if (violations.length > 0) {
  console.error("FAIL: filesystem write calls detected outside src/vault/:");
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line}:${v.col}: ${v.fn}(...)`);
  }
  console.error("");
  console.error("Rule: writes must live in src/vault/accessors/ (schema-validated) or");
  console.error("src/vault/artifacts.ts (run/defect/baseline path helpers). Out-of-zone");
  console.error("writes should be moved into the artifact helper layer, not carved out here.");
  process.exit(1);
}
console.log("OK: vault write discipline upheld (AST)");

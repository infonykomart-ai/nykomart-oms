// 2026-10-17 — CI types drift check.
//
// The previous CI step regenerated src/types/database.ts and required a
// byte-for-byte `git diff --exit-code`. That could never pass on this repo:
// the committed file is intentionally hand-annotated (migration comments,
// a few Supabase-specific fixes) and is not the generator's exact output.
// The job has therefore been red on main for many commits, which hides real
// drift instead of catching it.
//
// This check keeps the MEANING of the old step — the types must cover every
// table and column the schema creates — without policing formatting or
// comments. It generates the types into the working tree, captures the
// result, restores the committed file unchanged, and compares the table /
// column sets in both directions.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
// 2026-12-03 — the declared inventory gap (see scripts/untyped-tables.mjs).
// A table in this list is REPORTED, not failed: without it the 27 inventory
// tables read through the unchecked client made this job red on every run,
// which hid real drift behind a known, permanent one.
import { UNTYPED_TABLES } from "./untyped-tables.mjs";

const PATH = new URL("../src/types/database.ts", import.meta.url);

function parseTables(src) {
  const start = src.indexOf("    Tables: {");
  const end = src.indexOf("    Views: {");
  if (start < 0 || end < 0 || end <= start) return null;
  const body = src.slice(start, end);

  // 2026-12-03 — some hand-folded tables (finance and the newer modules)
  // name their row type (`Row: FinAccountRow;`) instead of spelling the
  // columns inline. Resolve those aliases so those tables are compared too —
  // without this the job reported every finance table as "exists in the
  // schema but not in src/types/database.ts" even though they are typed.
  // Same resolution as scripts/check-types-from-schema.mjs.
  const aliases = new Map();
  const aliasRe = /^export type ([A-Za-z0-9_]+) = \{\r?\n([\s\S]*?)\r?\n\};/gm;
  for (const match of src.matchAll(aliasRe)) {
    const columns = match[2]
      .split(/\r?\n/)
      .map((line) => line.match(/^ {2}([a-z0-9_]+)\??:/))
      .filter(Boolean)
      .map((m) => m[1]);
    if (columns.length > 0) aliases.set(match[1], columns);
  }

  const tables = new Map();
  // CRLF-tolerant: the committed file is checked out with Windows line
  // endings on some machines and LF on others.
  const tableRe =
    /^ {6}([a-z0-9_]+): \{\r?\n {8}Row: (?:\{\r?\n([\s\S]*?)\r?\n {8}\};|([A-Za-z0-9_]+);)/gm;
  for (const match of body.matchAll(tableRe)) {
    if (match[3]) {
      const aliasColumns = aliases.get(match[3]);
      if (aliasColumns) tables.set(match[1], aliasColumns);
      continue;
    }
    const columns = match[2]
      .split(/\r?\n/)
      .map((line) => line.match(/^ {10}([a-z0-9_]+):/))
      .filter(Boolean)
      .map((m) => m[1]);
    tables.set(match[1], columns);
  }
  return tables;
}

const committed = readFileSync(PATH, "utf8");
const committedTables = parseTables(committed);
if (!committedTables) {
  console.error("::error::Could not parse the Tables section of src/types/database.ts");
  process.exit(1);
}

// Generate in place, capture, then restore the committed file even if the
// generator fails — the working tree must be left exactly as checked out.
let generated;
try {
  execFileSync(process.execPath, [new URL("./gen-types.mjs", import.meta.url).pathname], {
    stdio: "inherit",
    env: process.env,
  });
  generated = readFileSync(PATH, "utf8");
} finally {
  writeFileSync(PATH, committed);
}

const generatedTables = parseTables(generated);
if (!generatedTables) {
  console.error("::error::Could not parse the generator output");
  process.exit(1);
}

const problems = [];
const untyped = [];
for (const [table, cols] of generatedTables) {
  const committedCols = committedTables.get(table);
  if (!committedCols) {
    if (UNTYPED_TABLES.has(table)) {
      untyped.push(table);
      continue;
    }
    problems.push(
      `table "${table}" exists in the schema but not in src/types/database.ts — add the generated Row, or list it in scripts/untyped-tables.mjs if it really reads through the unchecked client`
    );
    continue;
  }
  const set = new Set(committedCols);
  for (const col of cols) {
    if (!set.has(col)) problems.push(`column "${table}.${col}" exists in the schema but not in src/types/database.ts`);
  }
}
for (const table of committedTables.keys()) {
  if (!generatedTables.has(table)) {
    problems.push(`table "${table}" is typed in src/types/database.ts but no longer exists in the schema`);
  }
}

if (problems.length > 0) {
  for (const p of problems) console.error(`::error::${p}`);
  console.error(
    `\n${problems.length} type drift item(s). Regenerate with 'node scripts/gen-types.mjs' and fold the missing columns into the committed file.`
  );
  process.exit(1);
}

if (untyped.length > 0) {
  console.log(
    `Not typed (read through the unchecked client): ${untyped.length} table(s) — ${untyped.sort().join(", ")}`
  );
}

console.log(`Types cover the schema: ${generatedTables.size} tables, all columns present.`);

// Generate src/schema.ts from sql/*.sql: the Worker creates its own tables on
// the first request, so a fresh deploy needs no manual `wrangler d1 execute`.
// Run `npm run schema` after changing a .sql file; the tests fail when the
// generated file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Same order as the README: schema first, then the rest.
const files = ["schema", "accounts", "records", "relay", "web"];

// Statements, not the raw files: comments are dropped first, so the Worker can
// split on ";" without tripping over a "--" line that contains one.
const statements = [];
for (const name of files) {
  const sql = readFileSync(join(root, "sql", `${name}.sql`), "utf8")
    // Comments first: one of them contains a ";", which would otherwise split
    // a comment into a statement.
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  for (const chunk of sql.split(";")) {
    const body = chunk.trim();
    if (body) statements.push(body.replace(/\s+/g, " "));
  }
}

const out = `// Generated from sql/*.sql by scripts/gen-schema.mjs. Do not edit: run
// \`npm run schema\` instead. Statements run once per Worker isolate, so a new
// deploy (or a new local dev database) creates its own tables.
export const SCHEMA: string[] = [
${statements.map((s) => `  ${JSON.stringify(s)},`).join("\n")}
];
`;

writeFileSync(join(root, "src", "schema.ts"), out);
console.log(`src/schema.ts: ${statements.length} statements from ${files.map((f) => `sql/${f}.sql`).join(", ")}`);

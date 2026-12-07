// src/schema.ts is generated from sql/*.sql, and the Worker runs it to create
// its own tables on a fresh database (src/init.ts). This test fails when the
// generated file is stale, so a change to a .sql file cannot ship without the
// matching `npm run schema`.
//
//   node --test test/schema.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = ["schema", "accounts", "records", "relay", "web"];

// The same split scripts/gen-schema.mjs makes: comments dropped, then one
// statement per ";".
const statements = files.flatMap((name) =>
  readFileSync(join(root, "sql", `${name}.sql`), "utf8")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n")
    .split(";")
    .map((chunk) => chunk.trim().replace(/\s+/g, " "))
    .filter(Boolean),
);

const generated = readFileSync(join(root, "src", "schema.ts"), "utf8");

test("src/schema.ts matches sql/*.sql", () => {
  const lines = generated.split("\n").filter((l) => l.trim().startsWith('"'));
  const got = lines.map((l) => JSON.parse(l.trim().replace(/,$/, "")));
  assert.deepEqual(got, statements, "src/schema.ts is stale: run npm run schema");
});

test("every statement is idempotent", () => {
  for (const sql of statements) {
    assert.match(sql, /^CREATE (TABLE|INDEX) IF NOT EXISTS /, `not idempotent: ${sql}`);
  }
});

// A comment left in a statement is how a D1_ERROR near "rev" once took the
// whole server down: the text after "--" is not SQL.
test("no statement carries a comment or a line break", () => {
  for (const sql of statements) {
    assert.ok(!sql.includes("--"), `comment in a statement: ${sql}`);
    assert.ok(!sql.includes("\n"), `line break in a statement: ${sql}`);
  }
});

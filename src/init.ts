// The database creates itself. A new deploy has an empty D1 database, and
// asking the owner to run five `wrangler d1 execute` commands first is a step
// that only gets skipped. Every statement is CREATE ... IF NOT EXISTS, so
// running them against a database that already has its tables changes nothing.
//
// They run once per isolate, before the first request is answered, and the
// promise is shared: concurrent requests wait for the same run instead of
// racing each other with the same DDL.
//
// One statement at a time, not a batch: a batch is atomic, so a single bad
// statement would fail every request in the isolate and hide which one it
// was. Run apart, an "already exists" answer (a database created by hand from
// sql/*.sql, or a table added by a newer deploy) is ignored and the rest still
// lands.
import type { Bindings } from "./auth";
import { SCHEMA } from "./schema";

let ready: Promise<void> | null = null;

// alreadyExists: the object is there, which is what the statement wanted.
const alreadyExists = (e: unknown) => /already exists/i.test(String(e));

async function create(env: Bindings): Promise<void> {
  for (const sql of SCHEMA) {
    try {
      await env.DB.prepare(sql).run();
    } catch (e) {
      if (alreadyExists(e)) continue;
      // Name the statement: a bare D1_ERROR does not say which one broke.
      throw new Error(`${sql.slice(0, 80)}…: ${String(e)}`);
    }
  }
}

export function ensureSchema(env: Bindings): Promise<void> {
  if (!ready) {
    ready = create(env).catch((e) => {
      ready = null; // a transient failure must not poison the isolate for good
      throw e;
    });
  }
  return ready;
}

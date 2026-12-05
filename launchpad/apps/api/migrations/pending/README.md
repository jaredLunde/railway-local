# Pending migrations

Changes that are written but not shipped. The pre-deploy command
(`bun run src/migrate.ts`) runs the numbered files in `migrations/` and never
looks in here.

To try one against whatever `DATABASE_URL` points at:

```sh
bun run src/migrate.ts --pending unique-handles-naive --json
# {"ok":false,"name":"unique-handles-naive","duration_ms":41,"steps":[...],"error":"..."}
```

A file is plain SQL. A line of the form `-- step: <name>` starts a new step;
each step is sent to the server on its own, so a step can hold its own
`begin; ... commit;` or a statement that cannot run in a transaction
(`create index concurrently`). A file without step lines is one step. The
runner stops at the first step that fails, exits 1, and records nothing in
`schema_migrations`: promoting a pending change means moving it into
`migrations/` with the next number.

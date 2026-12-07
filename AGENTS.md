# ziptask — agent guide

## 1. Overview
MCP task tracker for AI agents: the state layer (statuses, deps, leases, versions) over SQLite. Content stays in files; token-minimalism is the core design principle. Sources of truth: the wire protocol in `src/mcp/instructions.md`, the domain rules in `src/core/tasks.ts`, the decisions in the artifacts repo (`ziptask/adr/`, `ziptask/plans/`).

## 2. Stack & toolchain
- Bun 1.4.5, TypeScript, `@modelcontextprotocol/{server,client}` (MCP SDK v2), `bun:sqlite` (WAL, no ORM), zod v4, biome (lint + format).
- Bare `Bun.serve`: MCP StreamableHTTP at `/mcp`, `GET /health`, experimental read API; stdio entry — `docs/http-endpoints.md`.
- Run: `bun run start` (HTTP, random port), `bun run start:stdio`.
- Config: optional `settings.json` (`--settings` or `ZIPTASK_SETTINGS`), then env overrides (`ZIPTASK_DB`, `ZIPTASK_PORT`, …) — `docs/configuration.md`.

## 3. Verification commands
- `bun test` · `bunx biome check src/ scripts/ deploy/` · `bunx tsc --noEmit` · smoke `bun run src/smoke.ts`.

## 4. Code conventions
- No comments in code, except where an explanation is strictly necessary (non-obvious invariant, security note, ADR reference); extend or generalise an existing module before writing a new one.
- Name files after their contents — no `helpers`/`utils`/`common`/`misc` (`tasks.ts`, not `task-utils.ts`).
- Token-minimalism: `description` only via explicit `fields`; omit-null in JSON; sanitize `|` in titles (`sanitizePipe`).
- DB is pure state: no `task_path`/`result_path`/`parent_id` — paths live in description/comment text, task text is English. Carve-out: `epic_id`/`is_epic` are structural membership columns (single-level bounded).
- Migrations: an ordered, append-only SQL list in `src/db/migrations.ts` (the row count is the schema version) — the released prefix is frozen.
- Folders: SQL under `src/db/`; domain types + service logic under `src/core/`; thin MCP layer under `src/mcp/`; harnesses at `src/` root. Import direction `mcp/` → `core/` → `db/`; `db/` may import types and leaf-level pure helpers/constants from `core/` (never domain behaviour) — `src/db/sql.ts` owns the status-derived fragments (`IN`-lists, the shared `SELECT`), while the statements themselves live with the repo functions.
- Statuses, terminal set, transition table, length limits and the priority list live in `src/core/tasks.ts` — do not re-implement them ad hoc.

## 5. Testing setup + gotchas
- Unit tests `src/*.test.ts` per domain share `src/test-context.ts` (bun:test, per-test temp DBs); the smoke harness is `src/smoke.ts`.
- Test DBs go under `/tmp/opencode`: SQLite fsyncs on `/mnt/external` are ~30× slower.
- bun:sqlite strict binding types: keep all binds the same type; cast LIMIT with `Math.floor()`.
- MCP SDK + zod v4: a tool handler must return a `type` alias, not an `interface` — `CallToolResult` is `$loose`, so interfaces fail tsc with a misleading overload error.

## 6. Branching & hosting
- Remote: GitHub `zumik3-del/ziptask`. Never commit `data/`, `.test-data/`, `node_modules/`.
- Git scan safety: never enumerate every ref or run `git ls-tree -r`/`git show` per ref — that fan-out can retain GBs. Prefer `rg` on checked-out files; for history use a named ref, an explicit path, `--max-count` and bounded output.
- Release (merge-driven): bump `version` on `dev` (`chore: bump version to X.Y.Z`), open the PR dev→main; the user merges. `release.yml` on `main` creates the tag + Release with `ziptask-linux-x86_64` and `ziptask-<TAG>-linux-x86_64.tar.gz`; install/update/uninstall go through the vendored `deploy/` framework.

## 7. Memory conventions
- SynaptoMind `cwd`: `/mnt/external/zum/PROJECTS/local/ziptask` (slug in §10).

## 8. Known pitfalls
- Do not reintroduce webhooks/Redis/Hono — rejected (pull model, MCP-only).
- Old v1 DBs are schema-incompatible — delete, do not migrate.
- Re-parenting between epics has no API tool (`epic_id` is immutable): use the SQL recipe in `docs/epics.md`; verify the target is a non-terminal, non-sub-task epic and bump `version = version + 1` in the same statement, so a stale client version cannot match a row whose `epic_id` moved.

## 9. Delegation map
Roles and handoffs → global `AGENTS.md`; project delta: each role verifies against the §3 commands.

## 10. Workspace & communication
- Project slug: `ziptask` — state it once, here, and use it verbatim for both systems: the `forgejo_artifacts` `project:` argument (documents under `ziptask/`) and the tracker `project:` argument (`docs/projects.md`); the two register independently, never infer one from the other.

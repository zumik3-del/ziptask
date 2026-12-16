# Changelog

All notable changes to this project are documented in the [GitHub Releases](https://github.com/zumik3-del/ziptask/releases).

## v0.10.2

The `deploy/app.env` checksum record is refreshed for `lib/common.sh`, and `release.yml` now runs the same full `biome check src/ scripts/ deploy/` scope as CI. Reference docs are aligned with the code and the Renovate/CodeQL workflow action pins are updated. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.10.2) for details.

## v0.10.1

The task-id argument is `id` everywhere, `claim_task` included: the `task_id` spelling is removed rather than deprecated (breaking), so a stale caller is answered `INVALID: unknown argument task_id on <tool> (accepted: …)` and changes no state. The shipped MCP instructions land at 1168 tokens from 1980 (4387 characters from 7415), each dropped sentence replaced by a tool description, a schema bound or a runtime refusal, and a 4500-character guard keeps the fixed-context budget from regrowing a sentence at a time; the reference docs state the same rule. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.10.1) for details.

## v0.10.0

A transport guard fronts HTTP: `Host` before `Origin`, both against the loopback set plus `http.allowedHosts`/`http.allowedOrigins` (three new `ZIPTASK_HTTP_*` keys); `/api` echoes the validated `Origin` instead of `*`, `/mcp` keeps its JSON-RPC `403` bodies, and a non-loopback bind refuses to start unconfigured (breaking). `list_tasks` is index-backed again behind a new ordering index (p95 217 ms → 0.38 ms), the candidate scan reads only `id`+`depends_on` (p50 73 ms → 31 ms), and three dead indexes go on the v33 → v36 upgrade. Bootstrap serializes in one `IMMEDIATE` transaction, an epic close re-checks its children inside it, a configuration failure is one structured record, `sqlite.synchronous` is configurable with handles closed on a failed startup, and the sweeper runs `unref`'ed behind once-installed signal handlers. The MCP layer allowlists picked fields, guards unknown arguments once, budgets batch JSON at 4000 code points, bounds the port to 0–65535 and counts limits in code points. Tooling adds a single `.bun-version` pin, a CI coverage floor and `bun audit`, drops an unused core dependency, and passes one app-wide style and type sweep. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.10.0) for details.

## v0.9.2

The status-write rules leave the storage lane: `transitionStatus` applies a core-computed `StatusWrite` and no longer branches on the target status, the reaper passes `completed_at`, and `insertTask` takes its status and `max_attempts` as inputs. Two guards stop enforcing the wrong thing — the reaped reads now advertise `idempotentHint`, and the `db/`→`core/` boundary check is an allowlist with fixture tests — while the payload budget becomes a 7000-character ceiling instead of a frozen measurement. `GET /api/task/:id` reports a failed comments read instead of answering an empty list, and the annotation matrix is documented. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.9.2) for details.

## v0.9.1

MCP tool annotations on all 14 tools, with the reaping query tools (`get_task`, `list_tasks`, `list_queue`, `get_timeline`) advertised as mutating rather than read-only; a `get_template` description that names its four templates and the tool each feeds; and a test guard on the description-plus-schema payload. Also fixes the `deploy/` `app_version` default command, which aborted installs and updates. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.9.1) for details.

## v0.9.0

Dependency and CI maintenance — Dependabot replaced by a self-hosted Renovate run, with GitHub Actions, Bun and lock-file pins updated — plus the config-independent `--version`/`--help` handling and the experimental read-API error fixes merged since v0.8.0. See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.9.0) for details.

## v0.8.0

See the [release notes](https://github.com/zumik3-del/ziptask/releases/tag/v0.8.0) for details.

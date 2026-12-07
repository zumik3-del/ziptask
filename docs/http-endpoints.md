# HTTP endpoints

`bun run start` (and the systemd service) exposes a small HTTP surface next to the MCP transport. ziptask is MCP-first, not MCP-only: the task API is MCP, plus two experimental REST-style read endpoints (`/api/tasks` and `/api/task/:id`) kept for external clients and lightweight consumers.

| Method & path | Purpose |
|---|---|
| `POST` / `GET` / `DELETE` `/mcp` | MCP StreamableHTTP transport — the client-facing API (tool calls, SSE stream, session teardown) |
| `GET /health` | Liveness probe, always `{"ok":true}` plus `version` (the running package version) |
| `GET /api/tasks` | **Experimental** read-only task list by project (lightweight REST consumers) |
| `GET /api/task/:id` | **Experimental** read-only task view (subagentix integration) |

Every path returns `404` `Not Found` when it does not match (`OPTIONS` under `/api/` is the one exception: it answers `204` for an allowed origin whatever the path, so a preflight never fails on a misrouted URL). No endpoint authenticates — keep the listener bound to `127.0.0.1` (`ZIPTASK_HOST`/`settings.json`) and put an authenticating reverse proxy in front if it must be reachable from other hosts.

The two `/api/*` read endpoints are browser-facing, so their CORS headers echo the **validated** `Origin` — see [Host and Origin validation](#host-and-origin-validation); `/mcp` carries no CORS headers: it is an agent-to-server channel, not a page fetch.

## Host and Origin validation

Every request passes one transport-level guard at the top of the Bun `fetch` handler (`transportRejection`, `src/server.ts`) before the URL is parsed, a route is dispatched or the session registry is touched: a rejected request reads no body and consumes neither a session slot nor a reservation. `Host` is checked first, then `Origin`.

| Header | Effective allowlist | Rejection |
|---|---|---|
| `Host` | `localhostAllowedHostnames()` ∪ `http.allowedHosts` | `403` |
| `Origin` | `localhostAllowedOrigins()` ∪ `http.allowedOrigins` | `403` |

Both lists are port-agnostic hostname lists: entries are trimmed, lowercased and reduced to their hostname (IPv6 stays bracketed), and wildcards are not supported. The loopback set (`localhost`, `127.0.0.1`, `[::1]`) is always unioned in and cannot be removed — the deploy health gate polls `http://127.0.0.1:<port>/health`. `http.allowedOrigins` additionally accepts a `<scheme>://*` entry for a browser extension; `http://*` and `https://*` are not honoured. A missing or empty `Origin` passes (non-browser clients such as the MCP SDK, curl and opencode send none); the literal `Origin: null` and unparseable origins are rejected.

On `/mcp` a rejection is the MCP SDK's JSON-RPC `403` body (`hostHeaderValidationResponse`/`originValidationResponse`); every other route answers `403` with `{"error":"FORBIDDEN: invalid host"}` or `{"error":"FORBIDDEN: invalid origin"}` — a guard-level code deliberately outside the service `ErrorCode` vocabulary. The rejected value is logged at `warn`, truncated to 200 characters, and never echoed in an `/api` body. A non-loopback `ZIPTASK_HOST` refuses to start unless `http.allowedHosts` is non-empty or `http.allowNonLoopbackBind` is `true` ([Configuration](configuration.md#environment-variables)).

```bash
curl -si -H 'Host: evil.example'   http://127.0.0.1:PORT/health                       # 403 invalid host
curl -si -H 'Origin: https://evil.example' 'http://127.0.0.1:PORT/api/tasks?project=p'  # 403 invalid origin
curl -si -H 'Origin: http://localhost:5173' 'http://127.0.0.1:PORT/api/tasks?project=p' # 200 + ACAO echo
```

The CORS response of the browser-facing `/api/*` endpoints echoes that validated `Origin`: `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`, `Access-Control-Allow-Methods: GET, OPTIONS`, `Access-Control-Allow-Headers: Content-Type` — on success, error and preflight alike. When the request carries no `Origin` there is no `Access-Control-Allow-Origin`; the header is never `*` and `Access-Control-Allow-Credentials` is never sent. An `OPTIONS` preflight for an allowed origin returns `204` with no body; a disallowed origin is the `403` above. Both allowlists are configurable ([Configuration](configuration.md#environment-variables)).

Every `/api/*` error goes through one helper (`apiError`, `src/server.ts`), which fixes both the status and the body shape: `NOT_FOUND` → `404`, any other service error code → `400`, unless the handler passes a status of its own — the unknown `project` check below is the only caller that does, and it passes `404`. The body is always `{"error":"<CODE>: <message>"}` (`formatError`, `src/core/result.ts`), the same `<CODE>: <message>` vocabulary the MCP tools return, and a code that carries no message renders as `<CODE>:`.

`GET /health` is purely additive over `{"ok":true}`: `version` carries the running package version (no leading `v`) so the deploy framework's health gate can compare it against the target release (`HEALTH_VERSION_FIELD`, `expected = ${TAG#v}`).

## MCP stream resumability

Each MCP HTTP session retains its latest 1000 events in memory. A `GET /mcp` with a non-empty `Last-Event-ID` from that session's retained window replays subsequent retained events from the same stream. Older events are evicted as the window fills.

For an existing session, an unknown, another session's, or evicted event ID returns HTTP `400` with a JSON-RPC error instead of opening a replay stream; the session remains available. This differs from HTTP `404` for an unknown or terminated session, which is checked first.

Direct HTTP clients can read the JSON error message. The MCP SDK client receives `400 Bad Request` without that message; automatic recovery is not guaranteed, so client applications must handle the error and decide how to recover.

## `GET /api/tasks` (experimental)

A provisional, read-only endpoint that lists tasks of one project, optionally filtered by status. Intended for lightweight REST consumers (e.g. the OpenCode TUI plugin) that do not speak MCP. It routes through the same service layer as the MCP tools.

Query parameters:

| Param | Required | Description |
|---|---|---|
| `project` | yes | project slug |
| `status` | no | one of `queued`, `in_progress`, `review`, `done`, `failed`, `blocked`, `canceled`, `open` |
| `limit` | no | max number of tasks; absent → the server default (`defaults.listLimit`, 50), capped at 1000 |

```jsonc
{
  "tasks": [ { "id": 42, "title": "…", "status": "in_progress", "priority": "p2" } ],
  "total": 1
}
```

Errors:

| Condition | Status | Body |
|---|---|---|
| missing `project` | `400` | `{"error":"INVALID: project required"}` |
| unknown `project`, other projects exist | `404` | `{"error":"INVALID: unknown project 'x' (known: ...)"}` |
| unknown `project`, no project defined at all | `404` | `{"error":"INVALID: unknown project 'x' (no projects defined; create one with create_project)"}` |
| invalid `status` | `400` | `{"error":"INVALID: invalid status"}` |
| invalid `limit` | `400` | `{"error":"INVALID: invalid limit"}` |

Both unknown-`project` rows are `404` although their code is `INVALID`, because no code separates them from the missing parameter: a slug that resolves to no project is a missing resource, while the absent parameter is a refused request, so `handleTaskList` (`src/server.ts`) resolves an explicitly supplied `project` itself and answers `404` there. An invalid `status` or `limit` is checked first, so `?project=<unknown>&status=<invalid>` is `400`.

Because it routes through the service, this read also triggers the [lazy lease reap](mcp-tools.md#reads-and-lease-reap).

## `GET /api/task/:id` (experimental)

A provisional, read-only endpoint that is **an intentional integration endpoint for the subagentix client** — a REST-style consumer that does not speak MCP. It is not a general-purpose public API and its response shape is subject to change (the comment in `src/server.ts` marks it `EXPERIMENTAL`). It goes through the same service layer as the MCP tools.

```jsonc
{
  "task": { "id": 42, "title": "…", "description": "…", "status": "in_progress", "priority": "p2", "project": "myproj", "…": "…" },
  "blocked_by": [7],                 // dependency ids that are not terminal yet
  "subtasks": { "total": 3, "open": 1, "done": 2, "failed": 0, "canceled": 0 },
  "comments": [ { "id": 1, "agent": "developer", "content": "…", "type": "comment", "created_at": "…" } ]
}
```

- `task` is the **whole task row**, including `description`. This is the key difference from the token-minimal MCP `get_task`, which omits `description` unless it is requested explicitly via `fields`.
- `project` on the task row is the project **slug** (`null` for a row that has no `project_id` — a fresh DB has no projects). The internal integer `project_id` is never serialized.
- `blocked_by` lists the dependency ids that are not terminal.
- `subtasks` is present only when the task is an epic with at least one child — the same derived roll-up as `get_task fields:["subtasks"]`.
- `comments` holds the task's comment and resolution rows, oldest first (the same rows the MCP `get_timeline` surfaces).
- The endpoint is **by id and unscoped**: it takes no project argument and is unaffected by the scope rule that governs the enumerating MCP tools ([Projects and scope](mcp-tools.md#projects-and-scope)).

Errors:

| Condition | Status | Body |
|---|---|---|
| non-integer or empty id | `400` | `{"error":"INVALID: invalid task id"}` |
| unknown id | `404` | `{"error":"NOT_FOUND:"}` |

A well-formed id that matches no row fails as `NOT_FOUND` with an empty message (`getTaskView`, `src/core/task-query.ts`), which is why the body ends at the colon.

Because it routes through the service, this read also triggers the [lazy lease reap](mcp-tools.md#reads-and-lease-reap) — it can change task state and bump `version`.

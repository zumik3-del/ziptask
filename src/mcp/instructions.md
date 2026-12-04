# ziptask wire protocol

Server owns state (statuses, deps, leases, versions) over SQLite; content stays in files; task text is English. This is the one-screen contract — each tool's arguments and bounds are in its own description, the full reference is `docs/mcp-tools.md`.

## Statuses

`STATUS_CODES`: `0` not_found, `1` queued, `2` in_progress, `3` review, `4` done, `5` failed, `6` blocked, `7` canceled, `8` open.

Flow `queued -> in_progress -> review -> done` for regular tasks, `open -> done|failed|canceled` for epics. `review` is reachable only from `in_progress`: a `blocked` task re-enters `in_progress` first, while `review -> in_progress` is the "work sent back" edge and asks no dep question. `open` is epic-only and never leased. `done`/`failed`/`canceled` are closed for work: no holder, never block a dependent, never reopen; `failed -> canceled` is the administrative withdrawal. `blocked` is a manual flag.

Readiness comes from `depends_on` at read time: an unsatisfied dep keeps the task `queued` and hides it from `list_queue` and auto-claim.

Leases: `claim_task` is the door to a lease, and a non-renewal entry into `in_progress` must clear the same bar (not an epic, deps satisfied). `assignee` is the lease holder and nothing else — written on `in_progress`, cleared on every other status, so a task is born `queued` without one. Renew with `update_status(..., renew: true)` about every `lease_ttl_min`/3: renewing is liveness, not progress — a refund needs `reset_attempts: true` + a comment. An expired lease charges one `attempts` step: requeued, or `failed` once the budget is spent; a late renewal cannot resurrect it.

## Priorities

`p0` (highest urgency) → `p3` (lowest), default `p2`; the number `0..3` and the digit string `"0".."3"` are accepted and stored as `"pN"`; queue order is `ORDER BY priority` (lexicographic, `p0` first).

## Projects

`project` (a lowercase slug) is required on exactly the enumerating calls: `create_task` (always), `list_queue` (always), `list_tasks` (unless `ids` is non-empty), `claim_task` (auto-pick only). No default, no all-projects mode. By-id tools declare no `project`; `create_task` is refused in the reserved `legacy` project and in an archived one (existing work stays readable and claimable); `depends_on`/`epic_id` must point into the same project. So auto-claim is orchestrator-only in practice: a subagent holds no slug and is handed an id.

## Tools

Unknown argument keys are refused before any state change and the error lists the accepted ones. Task fields come via `fields` — `description`/`project` only there (reads answer brief defaults) — and `max_field_chars` truncates. Build `description` from `get_template("task")`/`("epic")` and a comment from `comment-success`/`comment-failure`: one English line with the verified outcome and the command that proves it.

## Lifecycle

1. `get_task` — the description is the contract.
2. `claim_task` with the task id; keep the response's `id` + `version`.
3. Long work: renew before `lease_ttl_min`/3 elapses (holder only; the version bumps, keep the new one).
4. Work, then `update_status(id, agent, "review", version)` + `add_comment`.
5. `CONFLICT` -> re-read `get_task` `version` and retry. `CONFLICT: lease held by <other>` -> not yours: hand it back through that agent (it renews or parks it `blocked`). `CONFLICT: lease held by null` -> park `blocked`, then `claim_task` for a fresh lease.
6. Lease expired -> one `attempts` step spent: requeued, or `failed` once the budget is spent; re-claim and treat the old `version` as stale.
7. Cannot finish -> `blocked`/`failed` + a comment with the cause.
8. Budget spent by accident -> fix the cause, then from `blocked` `update_status(..., "queued", version, reset_attempts: true, comment: "<why>")` (a still-`queued` task has no self-edge: park it first). A closed task is never reopened: recreate a `failed` one or close it out as `canceled`.
9. A refused entry into `in_progress` (epic, open dep) writes nothing for that task: the reaper ahead of the guard may already have requeued it.
10. `in_progress` with only `lease_renewed` for more than one `lease_ttl_min` -> presumed dead: park `blocked` + triage.
11. Epics: `open`, never leased, closed directly to `done`/`failed`/`canceled` only when every sub-task is terminal (`CHILDREN: N sub-tasks not terminal`); a task is promoted to an epic only from `queued`, which rewrites the status, drops the lease and bumps `version`.

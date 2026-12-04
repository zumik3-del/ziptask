import type { McpServer, ToolAnnotations } from '@modelcontextprotocol/server'
import { z } from 'zod/v4'
import type { Task } from '../core/tasks'
import type { TaskService } from '../core/service'
import type { SvcResult, SvcError } from '../core/types'
import { foldResult, formatError } from '../core/result'

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

export function jsonResult(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] }
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: 'text', text }] }
}

export function errorResult(msg: string): ToolResult {
  return { content: [{ type: 'text', text: msg }], isError: true }
}

export function errorTool(error: SvcError): ToolResult {
  return errorResult(formatError(error))
}

export function toToolResult<T>(r: SvcResult<T>): ToolResult {
  return foldResult(r, jsonResult, errorTool)
}

export function truncateChars(value: string, maxChars?: number): string {
  if (maxChars === undefined || maxChars <= 0 || value.length <= maxChars) return value
  const points = Array.from(value)
  if (points.length <= maxChars) return value
  return `${points.slice(0, maxChars).join('')}…(+${points.length - maxChars} chars)`
}

const TASK_FIELD_TABLE = {
  id: true,
  title: true,
  description: true,
  status: true,
  priority: true,
  assignee: true,
  reporter: true,
  depends_on: true,
  attempts: true,
  max_attempts: true,
  lease_expires_at: true,
  version: true,
  created_at: true,
  updated_at: true,
  completed_at: true,
  epic_id: true,
  is_epic: true,
  project: true
} satisfies Record<keyof Task, true>

export const TASK_FIELDS: readonly string[] = Object.freeze(Object.keys(TASK_FIELD_TABLE))

const TASK_FIELD_SET: ReadonlySet<string> = new Set(TASK_FIELDS)

// `fields` is caller input: resolve it against TASK_FIELDS instead of the task object, so a
// prototype key (`constructor`, `__proto__`, `toString`) is never read as a field, and return a
// prototype-free record so a later `picked[f]` lookup cannot read one either. An unknown name is
// ignored, not an error.
export function pickFields(
  src: Task,
  fields: string[],
  maxChars?: number
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null)
  for (const f of fields) {
    if (!TASK_FIELD_SET.has(f)) continue
    const v = (src as unknown as Record<string, unknown>)[f]
    if (v !== null && v !== undefined)
      out[f] = typeof v === 'string' ? truncateChars(v, maxChars) : v
  }
  return out
}

export const PROJECT_ARG = z
  .string()
  .optional()
  .describe('project slug; required on every enumerating call (no default, no all-projects mode)')

export const TASK_ID = z.number().int().positive()

// One definition of the canonical by-id key: every by-id shape spreads TASK_ID_KEYS, so no tool
// can advertise a different spelling. claim_task alone makes it optional for the auto-pick branch.
export const TASK_ID_KEYS = { id: TASK_ID }

export const TASK_ID_OPT_KEYS = { id: TASK_ID_KEYS.id.optional() }

export function rejectUnknownArgs(tool: string, shape: object, args: object): ToolResult | null {
  const accepted = Object.keys(shape).sort()
  const unknown = Object.keys(args).filter((k) => !accepted.includes(k))
  if (unknown.length === 0) return null
  unknown.sort()
  return errorResult(
    `INVALID: unknown argument${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')} on ${tool} (accepted: ${accepted.join(', ')})`
  )
}

export const READ_ONLY_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
})

export const MUTATING_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
})

// get_task, list_tasks, list_queue and get_timeline reap expired leases (src/core/task-query.ts).
// The reap is a consequence of elapsed time, not of the call, so these stay non-destructive,
// and repeating the call over the same rows changes nothing, so idempotentHint holds.
export const REAPED_READ_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
})

export const DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false
})

// One registration seam for every tool: the advertised inputSchema is always
// z.object(shape).catchall(z.unknown()). Without the catchall the SDK strips an unknown argument
// before a handler's rejectUnknownArgs sees it, so the INVALID: unknown argument… refusal
// disappears — keeping the pass-through here means no tool can quietly regain the stripping
// behaviour. The guard itself runs in each handler, so it also holds for a direct call and runs
// exactly once per tool call.
export type ToolSpec<S extends z.ZodRawShape> = {
  name: string
  description: string
  annotations: ToolAnnotations
  shape: S
  run: (svc: TaskService, args: z.infer<z.ZodObject<S>>) => ToolResult
}

export function registerTool<S extends z.ZodRawShape>(
  server: McpServer,
  svc: TaskService,
  spec: ToolSpec<S>
): void {
  server.registerTool(
    spec.name,
    {
      description: spec.description,
      annotations: spec.annotations,
      inputSchema: z.object(spec.shape).catchall(z.unknown())
    },
    (args) => spec.run(svc, args)
  )
}

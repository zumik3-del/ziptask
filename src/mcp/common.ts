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

export function pickFields(
  src: Task,
  fields: string[],
  maxChars?: number
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    if (f in src) {
      const v = (src as unknown as Record<string, unknown>)[f]
      if (v !== null && v !== undefined)
        out[f] = typeof v === 'string' ? truncateChars(v, maxChars) : v
    }
  }
  return out
}

export const PROJECT_ARG = z
  .string()
  .optional()
  .describe('project slug; required on every enumerating call (no default, no all-projects mode)')

export const TASK_ID = z.number().int().positive()

// One definition of the canonical by-id key: every by-id shape spreads TASK_ID_KEYS, so no tool
// can advertise a different spelling. claim_task alone also keeps the pre-1.0 `task_id` alias.
export const TASK_ID_KEYS = { id: TASK_ID }

export const TASK_ID_ALIAS_KEYS = {
  id: TASK_ID_KEYS.id.optional(),
  task_id: TASK_ID_KEYS.id.describe('deprecated alias of id').optional()
}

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
// z.object(shape).catchall(z.unknown()). Without the catchall the SDK strips an unknown
// argument before it reaches rejectUnknownArgs, so the INVALID: unknown argument… refusal
// disappears — keeping the pass-through and the guard here means a new tool cannot forget either.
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
    async (args) => {
      const refusal = rejectUnknownArgs(spec.name, spec.shape, args)
      if (refusal) return refusal
      return spec.run(svc, args)
    }
  )
}

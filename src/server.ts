import {
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  hostHeaderValidationResponse,
  isLegacyRequest,
  originValidationResponse,
  readRequestBody,
  validateHostHeader,
  validateOriginHeader
} from '@modelcontextprotocol/server'
import type { EventStore, JSONRPCMessage } from '@modelcontextprotocol/server'
import type { TaskService } from './core/service'
import { formatError } from './core/result'
import { TASK_STATUS_VALUES } from './core/tasks'
import type { Task, TaskPriority, TaskStatus } from './core/tasks'
import type { SvcError } from './core/types'
import { createMcpServer } from './mcp/server'
import type { Logger } from './logger'
import { nonLoopbackBindRefusal, resolveAllowedHosts, resolveAllowedOrigins } from './config'
import { createLogger, normalizeError } from './logger'
import { VERSION } from './version'
import { SessionRegistry, type Session } from './session-registry'
import {
  DEFAULT_HTTP_MAX_BODY_BYTES,
  DEFAULT_HTTP_MAX_SESSIONS,
  DEFAULT_HTTP_SESSION_TTL_MS,
  SESSION_CLEANUP_INTERVAL_MS
} from './defaults'

export type { Session } from './session-registry'

export const SSE_KEEPALIVE_MS = 10_000
export const HTTP_IDLE_TIMEOUT_SEC = 60
export const MAX_EVENT_STORE_EVENTS = 1000

export const CORS_ALLOW_METHODS = 'GET, OPTIONS'
export const CORS_ALLOW_HEADERS = 'Content-Type'

export function withCors(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers)
  headers.set('Vary', 'Origin')
  if (origin !== null) headers.set('Access-Control-Allow-Origin', origin)
  headers.set('Access-Control-Allow-Methods', CORS_ALLOW_METHODS)
  headers.set('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

export async function readBodyWithLimit(
  req: Request,
  maxBytes: number
): Promise<{ body: string; oversized: boolean }> {
  const result = await readRequestBody(req, maxBytes)
  return result.tooLarge ? { body: '', oversized: true } : { body: result.text, oversized: false }
}

export function trackStreamActivity(
  response: Response,
  session: Pick<Session, 'lastAccess'>
): Response {
  const contentType = response.headers.get('content-type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) return response
  const tracked = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        session.lastAccess = Date.now()
        controller.enqueue(chunk)
      }
    })
  )
  return new Response(tracked, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}

export class InMemoryEventStore implements EventStore {
  private events = new Map<string, { streamId: string; message: JSONRPCMessage }>()
  private seq = 0
  private lastEventTs = 0

  private eventTimestamp(): number {
    const now = Date.now()
    this.lastEventTs = now > this.lastEventTs ? now : this.lastEventTs + 1
    return this.lastEventTs
  }

  private generateEventId(streamId: string): string {
    const EVENT_SEQ_PAD_WIDTH = 10
    return `${streamId}_${this.eventTimestamp()}_${String(++this.seq).padStart(EVENT_SEQ_PAD_WIDTH, '0')}`
  }

  async storeEvent(streamId: string, message: JSONRPCMessage): Promise<string> {
    const eventId = this.generateEventId(streamId)
    this.events.set(eventId, { streamId, message })
    while (this.events.size > MAX_EVENT_STORE_EVENTS) {
      const oldest = this.events.keys().next().value
      if (oldest === undefined) break
      this.events.delete(oldest)
    }
    return eventId
  }

  knowsEvent(eventId: string): boolean {
    return this.events.has(eventId)
  }

  async replayEventsAfter(
    lastEventId: string,
    { send }: { send: (eventId: string, message: JSONRPCMessage) => Promise<void> }
  ): Promise<string> {
    if (!lastEventId || !this.events.has(lastEventId)) return ''
    const streamId = this.events.get(lastEventId)!.streamId
    const snapshot = [...this.events.entries()]
    let found = false
    for (const [id, { streamId: sId, message }] of snapshot) {
      if (sId !== streamId) continue
      if (id === lastEventId) {
        found = true
        continue
      }
      if (found) await send(id, message)
    }
    return streamId
  }

  clear(): void {
    this.events.clear()
  }
}

export interface StartHttpOptions {
  svc: TaskService
  port: number
  host: string
  dbPath?: string
  maxSessions?: number
  sessionTtlMs?: number
  allowedHosts?: string[]
  allowedOrigins?: string[]
  allowNonLoopbackBind?: boolean
  logger?: Logger
  onShutdown?: () => void
}

type PeekResult =
  | { oversized: true }
  | { oversized: false; request: Request; agentName: string; isInitialize: boolean }

async function peekInitialize(
  req: Request,
  logger: Logger,
  maxBodyBytes: number
): Promise<PeekResult> {
  if (req.method !== 'POST')
    return { oversized: false, request: req, agentName: 'unknown', isInitialize: false }
  const { body, oversized } = await readBodyWithLimit(req, maxBodyBytes)
  if (oversized) {
    logger.warn('peekInitialize: request body exceeds the size limit', { maxBodyBytes })
    return { oversized: true }
  }
  const request = new Request(req.url, { method: req.method, headers: req.headers, body })
  let agentName = 'unknown'
  let isInitialize = false
  try {
    const parsed = JSON.parse(body)
    const init = Array.isArray(parsed) ? parsed.find((m) => m?.method === 'initialize') : parsed
    isInitialize = init?.method === 'initialize'
    const name = init?.params?.clientInfo?.name
    if (typeof name === 'string' && name.length > 0) agentName = name
  } catch (err) {
    logger.debug('peekInitialize: failed to parse request body', {
      err: err instanceof Error ? err.message : String(err)
    })
  }
  return { oversized: false, request, agentName, isInitialize }
}

const JSONRPC_SESSION_NOT_FOUND = -32001
const JSONRPC_BAD_REQUEST = -32000

const SESSION_NOT_FOUND = {
  jsonrpc: '2.0',
  error: { code: JSONRPC_SESSION_NOT_FOUND, message: 'Session not found' },
  id: null
}
const SESSION_REQUIRED = {
  jsonrpc: '2.0',
  error: { code: JSONRPC_BAD_REQUEST, message: 'Bad Request: Mcp-Session-Id header is required' },
  id: null
}
const LAST_EVENT_ID_NOT_REPLAYABLE = {
  jsonrpc: '2.0',
  error: {
    code: JSONRPC_BAD_REQUEST,
    message: "Bad Request: Last-Event-ID is not in this session's replay window"
  },
  id: null
}

export function projectTask(task: Task): {
  id: number
  title: string
  status: TaskStatus
  priority: TaskPriority
} {
  return { id: task.id, title: task.title, status: task.status, priority: task.priority }
}

// EXPERIMENTAL: provisional read-only endpoint, response shape subject to change.
// Every /api error goes through here, so the body is always the MCP vocabulary `<CODE>: <message>`
// and a missing resource is 404 while a refused request is 400.
function apiError(
  error: SvcError,
  status: number = error.code === 'NOT_FOUND' ? 404 : 400
): Response {
  return Response.json({ error: formatError(error) }, { status })
}

// EXPERIMENTAL: provisional read-only endpoint, response shape subject to change.
function handleTaskList(svc: TaskService, url: URL): Response {
  const project = url.searchParams.get('project') ?? undefined
  const status = url.searchParams.get('status') ?? undefined
  if (
    status !== undefined &&
    !TASK_STATUS_VALUES.includes(status as (typeof TASK_STATUS_VALUES)[number])
  ) {
    return apiError({ code: 'INVALID', message: 'invalid status' })
  }
  const limitRaw = url.searchParams.get('limit')
  let limit: number | undefined
  if (limitRaw !== null) {
    limit = Number(limitRaw)
    if (!Number.isInteger(limit) || limit <= 0) {
      return apiError({ code: 'INVALID', message: 'invalid limit' })
    }
  }
  // A requested slug that resolves to nothing is a missing resource, unlike the absent parameter
  // that listTasks itself refuses as INVALID: project required.
  if (project !== undefined) {
    const resolved = svc.projects.resolve(project)
    if (!resolved.ok) return apiError(resolved.error, 404)
  }
  const result = svc.listTasks({ project, status: status as TaskStatus, limit })
  if (!result.ok) return apiError(result.error)
  const tasks = result.data.tasks.map(projectTask)
  return Response.json({ tasks, total: result.data.total })
}

// EXPERIMENTAL: provisional read-only endpoint, response shape subject to change.
function handleTaskView(svc: TaskService, pathname: string): Response {
  const rawId = pathname.slice('/api/task/'.length)
  const id = Number(rawId)
  if (rawId.length === 0 || !Number.isInteger(id)) {
    return apiError({ code: 'INVALID', message: 'invalid task id' })
  }
  const view = svc.getTaskView(id)
  if (!view.ok) return apiError(view.error)
  const comments = svc.listComments(id)
  if (!comments.ok) return apiError(comments.error)
  return Response.json({
    task: view.data.task,
    blocked_by: view.data.blockedBy,
    ...(view.data.subtasks !== undefined ? { subtasks: view.data.subtasks } : {}),
    comments: comments.data
  })
}

const FORBIDDEN_INVALID_HOST = { error: 'FORBIDDEN: invalid host' }
const FORBIDDEN_INVALID_ORIGIN = { error: 'FORBIDDEN: invalid origin' }
const LOGGED_HEADER_VALUE_MAX = 200

function truncateLoggedValue(value: string | null): string {
  if (value === null) return ''
  return value.length > LOGGED_HEADER_VALUE_MAX
    ? `${value.slice(0, LOGGED_HEADER_VALUE_MAX)}…`
    : value
}

function originOf(req: Request): string | null {
  const origin = req.headers.get('origin')
  return origin === null || origin === '' ? null : origin
}

const MCP_PATH = '/mcp'

// Total by design: the guard this feeds runs before req.url is parsed, and the Host header it
// validates is attacker-controlled, so a value Bun cannot serialize (an out-of-range port, say)
// must fall through to the generic 403 body instead of throwing.
function pathnameOf(req: Request): string {
  try {
    return new URL(req.url).pathname
  } catch {
    return ''
  }
}

function isMcpPath(pathname: string): boolean {
  return pathname === MCP_PATH
}

// Transport-level guard: it runs before any route reads a body or touches the session registry, so
// a rejected request consumes neither a session slot nor a reservation. Host is checked before
// Origin.
function transportRejection(
  req: Request,
  allowedHosts: string[],
  allowedOrigins: string[],
  logger: Logger
): Response | undefined {
  const host = validateHostHeader(req.headers.get('host'), allowedHosts)
  if (!host.ok) {
    logger.warn('http request rejected: invalid host', {
      host: truncateLoggedValue(req.headers.get('host'))
    })
    const sdkResponse = isMcpPath(pathnameOf(req))
      ? hostHeaderValidationResponse(req, allowedHosts)
      : undefined
    return sdkResponse ?? Response.json(FORBIDDEN_INVALID_HOST, { status: 403 })
  }
  const origin = validateOriginHeader(req.headers.get('origin'), allowedOrigins)
  if (!origin.ok) {
    logger.warn('http request rejected: invalid origin', {
      origin: truncateLoggedValue(req.headers.get('origin'))
    })
    const sdkResponse = isMcpPath(pathnameOf(req))
      ? originValidationResponse(req, allowedOrigins)
      : undefined
    return sdkResponse ?? Response.json(FORBIDDEN_INVALID_ORIGIN, { status: 403 })
  }
  return undefined
}

const activeShutdowns = new Set<() => void>()
let signalHandlersInstalled = false

// Signal hooks are process-wide, so they are installed once and shared: every extra startHttp would
// otherwise stack another pair of listeners that outlive the server they belong to.
function installSignalHandlers(): void {
  if (signalHandlersInstalled) return
  signalHandlersInstalled = true
  const onSignal = () => {
    for (const shutdown of [...activeShutdowns]) shutdown()
    process.exit(0)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
}

export function startHttp(opts: StartHttpOptions) {
  const {
    svc,
    port,
    host,
    dbPath,
    maxSessions = DEFAULT_HTTP_MAX_SESSIONS,
    sessionTtlMs = DEFAULT_HTTP_SESSION_TTL_MS,
    allowedHosts = [],
    allowedOrigins = [],
    allowNonLoopbackBind = false,
    logger,
    onShutdown
  } = opts
  const svcLogger = logger ?? createLogger('http', 'off')
  const bindRefusal = nonLoopbackBindRefusal(host, allowedHosts, allowNonLoopbackBind)
  if (bindRefusal) throw new Error(bindRefusal)
  const hostAllowlist = resolveAllowedHosts(allowedHosts)
  const originAllowlist = resolveAllowedOrigins(allowedOrigins)
  const registry = new SessionRegistry({ logger: svcLogger, maxSessions, sessionTtlMs })
  const modernHandler = createMcpHandler((_ctx) => createMcpServer(svc), {
    legacy: 'reject',
    maxRequestBodySize: DEFAULT_HTTP_MAX_BODY_BYTES
  })

  // Housekeeping only: an unref()ed sweeper must not keep the process alive on its own.
  const cleanup = setInterval(() => registry.sweep(), SESSION_CLEANUP_INTERVAL_MS)
  cleanup.unref()

  const server = Bun.serve({
    port,
    hostname: host,
    idleTimeout: HTTP_IDLE_TIMEOUT_SEC,
    async fetch(req) {
      try {
        const rejected = transportRejection(req, hostAllowlist, originAllowlist, svcLogger)
        if (rejected) return rejected

        const url = new URL(req.url)
        const corsOrigin = originOf(req)

        if (url.pathname === '/health' && req.method === 'GET') {
          return Response.json({ ok: true, version: VERSION })
        }

        if (url.pathname.startsWith('/api/')) {
          if (req.method === 'OPTIONS') {
            return withCors(new Response(null, { status: 204 }), corsOrigin)
          }
          if (req.method === 'GET' && url.pathname === '/api/tasks') {
            return withCors(handleTaskList(svc, url), corsOrigin)
          }
          if (req.method === 'GET' && url.pathname.startsWith('/api/task/')) {
            return withCors(handleTaskView(svc, url.pathname), corsOrigin)
          }
          return withCors(new Response('Not Found', { status: 404 }), corsOrigin)
        }

        if (!isMcpPath(url.pathname)) {
          return new Response('Not Found', { status: 404 })
        }

        const sessionId = req.headers.get('mcp-session-id')

        if (sessionId) {
          const session = registry.get(sessionId)
          if (!session) {
            return Response.json(SESSION_NOT_FOUND, { status: 404 })
          }
          session.lastAccess = Date.now()
          const lastEventId = req.method === 'GET' ? req.headers.get('last-event-id') : null
          // The SDK must reach replayEventsAfter's synchronous lookup without an intervening
          // async yield; an SDK change there could allow eviction after this check.
          if (lastEventId && !session.replayWindow.knowsEvent(lastEventId)) {
            svcLogger.warn('mcp replay refused: Last-Event-ID outside the replay window', {
              session: sessionId,
              lastEventId
            })
            return Response.json(LAST_EVENT_ID_NOT_REPLAYABLE, { status: 400 })
          }
          return trackStreamActivity(await session.transport.handleRequest(req), session)
        }

        const isLegacy = await isLegacyRequest(req, undefined, {
          maxRequestBodySize: DEFAULT_HTTP_MAX_BODY_BYTES
        })
        if (!isLegacy) {
          return await modernHandler.fetch(req)
        }

        if (!registry.reserve()) {
          return Response.json({ error: 'Too many sessions' }, { status: 429 })
        }
        try {
          const peek = await peekInitialize(req, svcLogger, DEFAULT_HTTP_MAX_BODY_BYTES)
          if (peek.oversized) {
            return new Response('Payload Too Large', { status: 413 })
          }
          if (!peek.isInitialize) {
            return Response.json(SESSION_REQUIRED, { status: 400 })
          }

          const mcpServer = createMcpServer(svc)
          const eventStore = new InMemoryEventStore()
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            keepAliveMs: SSE_KEEPALIVE_MS,
            eventStore,
            maxRequestBodySize: DEFAULT_HTTP_MAX_BODY_BYTES,
            onsessioninitialized: (id) => {
              registry.open(id, {
                transport,
                lastAccess: Date.now(),
                agent: peek.agentName,
                replayWindow: eventStore
              })
            },
            onsessionclosed: (id) => {
              registry.close(id)
            }
          })
          transport.onclose = () => eventStore.clear()

          await mcpServer.connect(transport)
          const response = await transport.handleRequest(peek.request)
          const session = transport.sessionId ? registry.get(transport.sessionId) : undefined
          if (!session) {
            transport.close().catch(() => {})
            mcpServer.close().catch(() => {})
            return response
          }
          return trackStreamActivity(response, session)
        } finally {
          registry.release()
        }
      } catch (err) {
        svcLogger.error('http handler error', normalizeError(err))
        return new Response('Internal Server Error', { status: 500 })
      }
    }
  })

  const closeServer = server.stop.bind(server)

  const shutdown = () => {
    activeShutdowns.delete(shutdown)
    clearInterval(cleanup)
    registry.closeAll()
    closeServer(true)
    onShutdown?.()
  }

  // A direct stop must release the sweeper and the shutdown hook as well; both outlive the server
  // object otherwise, and the shared signal handler would keep calling into a dead instance.
  server.stop = (closeActiveConnections?: boolean) => {
    activeShutdowns.delete(shutdown)
    clearInterval(cleanup)
    return closeServer(closeActiveConnections)
  }

  activeShutdowns.add(shutdown)
  installSignalHandlers()

  svcLogger.info('ziptask started', {
    version: VERSION,
    host,
    port: server.port,
    dbPath: dbPath ?? ''
  })
  return server
}

import { describe, test, expect, beforeEach, afterEach, afterAll, spyOn } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { TaskService } from './core/service'
import { VERSION } from './version'
import { startTestServer, textOf, TEST_PROJECT_SLUG } from './test-context'
import type { TestServer } from './test-context'
import { readBodyWithLimit } from './server'
import { DEFAULT_HTTP_MAX_BODY_BYTES } from './defaults'
import {
  MAX_AGENT_LENGTH,
  MAX_CONTENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_DEPENDS_ON,
  MAX_TITLE_LENGTH
} from './core/tasks'

function getId(result: ReturnType<TaskService['createTask']>): number {
  if (!result.ok) throw new Error('createTask failed')
  return result.data.id
}

function getVersion(db: Database, id: number): number {
  return (db.query('SELECT version FROM tasks WHERE id = ?').get(id) as { version: number }).version
}

type RawResponse = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

// Bun's fetch refuses a custom Host header, so the guard cases go over a raw node:http request.
function rawHttp(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers: opts.headers ?? {},
        setHost: false
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          settled = true
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        })
      }
    )
    req.on('error', (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

function jsonBody(res: RawResponse): unknown {
  return JSON.parse(res.body)
}

const LOCALHOST_ORIGIN = 'http://localhost:5173'
const LOCAL_HOST = '127.0.0.1'
const MCP_INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'guard-test', version: '1.0.0' }
  }
})

describe('GET /api/task/:id HTTP endpoint', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  test('health returns 200', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/health`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.ok).toBe(true)
    expect(body.version).toBe(VERSION)
  })

  test('GET /api/task/:id → 200 with task, blocked_by, comments', async () => {
    const id = getId(
      srv.svc.createTask({ title: 'Test task', reporter: 'dev', description: 'a desc' })
    )
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.task).toBeDefined()
    expect(body.task.id).toBe(id)
    expect(body.task.title).toBe('Test task')
    expect(Array.isArray(body.blocked_by)).toBe(true)
    expect(body.blocked_by).toEqual([])
    expect(Array.isArray(body.comments)).toBe(true)
    expect(body.comments.length).toBe(0)
  })

  test('comments are in chronological order with expected shape', async () => {
    const id = getId(
      srv.svc.createTask({ title: 'Commented', reporter: 'dev', description: 'initial desc' })
    )
    srv.svc.addComment({ id, agent: 'alice', content: 'first comment' })
    srv.svc.addComment({ id, agent: 'bob', content: 'second comment' })

    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.comments.length).toBe(2)
    expect(body.comments[0].content).toBe('first comment')
    expect(body.comments[0].agent).toBe('alice')
    expect(body.comments[0].type).toBe('comment')
    expect(body.comments[0]).toHaveProperty('id')
    expect(body.comments[0]).toHaveProperty('created_at')
    expect(body.comments[1].content).toBe('second comment')
    expect(body.comments[1].agent).toBe('bob')
    expect(new Date(body.comments[0].created_at) <= new Date(body.comments[1].created_at)).toBe(
      true
    )
  })

  test('resolution comment type is preserved', async () => {
    const id = getId(srv.svc.createTask({ title: 'Resolution task', reporter: 'dev' }))
    const claimOk = srv.svc.claimTask({ agent: 'tester', taskId: id })
    expect(claimOk.ok).toBe(true)
    const v1 = getVersion(srv.db, id)
    const reviewOk = srv.svc.updateStatus({ id, agent: 'tester', status: 'review', version: v1 })
    expect(reviewOk.ok).toBe(true)
    const v2 = getVersion(srv.db, id)
    const doneOk = srv.svc.updateStatus({
      id,
      agent: 'tester',
      status: 'done',
      version: v2,
      comment: 'all good'
    })
    expect(doneOk.ok).toBe(true)

    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    const resolutionComment = body.comments.find((c: any) => c.type === 'resolution')
    expect(resolutionComment).toBeDefined()
    expect(resolutionComment.content).toBe('all good')
    expect(resolutionComment.agent).toBe('tester')
  })

  test('subtasks present for epic, omitted for plain task', async () => {
    const plainId = getId(srv.svc.createTask({ title: 'Plain', reporter: 'dev' }))
    const plainRes = await fetch(`http://127.0.0.1:${srv.port}/api/task/${plainId}`)
    const plainBody = (await plainRes.json()) as any
    expect(plainBody.subtasks).toBeUndefined()

    const epicResult = srv.svc.createTask({ title: 'Epic root', reporter: 'dev', epic: true })
    expect(epicResult.ok).toBe(true)
    const epicId = (epicResult as { ok: true; data: { id: number } }).data.id
    const subResult = srv.svc.createTask({ title: 'Sub of epic', reporter: 'dev', epic_id: epicId })
    expect(subResult.ok).toBe(true)
    const epicRes = await fetch(`http://127.0.0.1:${srv.port}/api/task/${epicId}`)
    const epicBody = (await epicRes.json()) as any
    expect(epicBody.subtasks).toBeDefined()
    expect(epicBody.subtasks.total).toBe(1)
    expect(epicBody.subtasks.open).toBe(1)
  })

  test('a failing comments read surfaces the error instead of an empty array', async () => {
    const id = getId(srv.svc.createTask({ title: 'Failing comments', reporter: 'dev' }))
    const spy = spyOn(srv.svc, 'listComments').mockReturnValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'comments read failed' }
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
      expect(res.status).toBe(404)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(await res.json()).toEqual({ error: 'NOT_FOUND: comments read failed' })
    } finally {
      spy.mockRestore()
    }
  })

  test('non-numeric id → 400', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/abc`)
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.error).toBeDefined()
    expect(body).toEqual({ error: 'INVALID: invalid task id' })
  })

  test('empty id → 400', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/`)
    expect(res.status).toBe(400)
  })

  test('unknown id → 404', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/99999`)
    expect(res.status).toBe(404)
    const body = (await res.json()) as any
    expect(body.error).toBeDefined()
  })

  test('blocked_by populated for task with unsatisfied deps', async () => {
    const depId = getId(srv.svc.createTask({ title: 'Dependency', reporter: 'dev' }))
    const id = getId(
      srv.svc.createTask({ title: 'Dependent', reporter: 'dev', depends_on: [depId] })
    )
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.blocked_by).toEqual([depId])
  })

  test('blocked_by empty when all deps satisfied', async () => {
    const depId = getId(srv.svc.createTask({ title: 'Done dep', reporter: 'dev' }))
    const claimOk = srv.svc.claimTask({ agent: 'dev', taskId: depId })
    expect(claimOk.ok).toBe(true)
    const v1 = getVersion(srv.db, depId)
    const reviewOk = srv.svc.updateStatus({
      id: depId,
      agent: 'dev',
      status: 'review',
      version: v1
    })
    expect(reviewOk.ok).toBe(true)
    const v2 = getVersion(srv.db, depId)
    const doneOk = srv.svc.updateStatus({ id: depId, agent: 'dev', status: 'done', version: v2 })
    expect(doneOk.ok).toBe(true)

    const id = getId(
      srv.svc.createTask({ title: 'Satisfied', reporter: 'dev', depends_on: [depId] })
    )
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.blocked_by).toEqual([])
  })
})

describe('GET /api/tasks HTTP endpoint', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  test('GET /api/tasks?project=<slug> returns 200 with { tasks, total } shape', async () => {
    const id1 = getId(srv.svc.createTask({ title: 'Task 1', reporter: 'dev', priority: 'p1' }))
    const id2 = getId(srv.svc.createTask({ title: 'Task 2', reporter: 'dev', priority: 'p2' }))

    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.total).toBe(2)
    expect(Array.isArray(body.tasks)).toBe(true)
    expect(body.tasks.length).toBe(2)
    expect(body.tasks[0]).toEqual({
      id: id2,
      title: 'Task 2',
      status: 'queued',
      priority: 'p2'
    })
    expect(body.tasks[1]).toEqual({
      id: id1,
      title: 'Task 1',
      status: 'queued',
      priority: 'p1'
    })
  })

  test('returns empty tasks list and total 0 when project has no tasks', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body).toEqual({ tasks: [], total: 0 })
  })

  test('status query filter returns matching tasks for valid status', async () => {
    getId(srv.svc.createTask({ title: 'Queued task', reporter: 'dev' }))
    const pId = getId(srv.svc.createTask({ title: 'In progress task', reporter: 'dev' }))
    const claim = srv.svc.claimTask({ agent: 'dev', taskId: pId })
    expect(claim.ok).toBe(true)

    const res = await fetch(
      `http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}&status=in_progress`
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.total).toBe(1)
    expect(body.tasks.length).toBe(1)
    expect(body.tasks[0].id).toBe(pId)
    expect(body.tasks[0].status).toBe('in_progress')
  })

  test('status query filter returns 400 with INVALID: invalid status for invalid status', async () => {
    const res = await fetch(
      `http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}&status=nonexistent_status`
    )
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.error).toBe('INVALID: invalid status')
  })

  test('limit query param limits returned tasks when positive integer', async () => {
    getId(srv.svc.createTask({ title: 'Task 1', reporter: 'dev' }))
    getId(srv.svc.createTask({ title: 'Task 2', reporter: 'dev' }))
    getId(srv.svc.createTask({ title: 'Task 3', reporter: 'dev' }))

    const res = await fetch(
      `http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}&limit=2`
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.total).toBe(3)
    expect(body.tasks.length).toBe(2)
  })

  test('limit query param returns 400 with INVALID: invalid limit for negative or non-integer values', async () => {
    const badLimits = ['-1', '0', 'abc', '1.5', 'NaN']
    for (const bad of badLimits) {
      const res = await fetch(
        `http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}&limit=${bad}`
      )
      expect(res.status).toBe(400)
      const body = (await res.json()) as any
      expect(body.error).toBe('INVALID: invalid limit')
    }
  })

  test('missing project parameter returns 400 with INVALID: project required', async () => {
    ;(srv.svc.projects as any).scope = undefined
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks`)
    expect(res.status).toBe(400)
    const body = (await res.json()) as any
    expect(body.error).toBe('INVALID: project required')
  })

  test('unknown project returns 404 with the service body verbatim', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks?project=unknown_project`)
    expect(res.status).toBe(404)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    const body = (await res.json()) as any
    expect(body).toEqual({
      error: `INVALID: unknown project 'unknown_project' (known: ${TEST_PROJECT_SLUG})`
    })
  })
})

describe('read API error contract (#2579)', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  test('GET /api/task/abc → 400 { error: "INVALID: invalid task id" }', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/abc`)
    expect(res.status).toBe(400)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(await res.json()).toEqual({ error: 'INVALID: invalid task id' })
  })

  test('GET /api/tasks?project=<unknown> on a store with no projects → 404 verbatim', async () => {
    srv.db.run('DELETE FROM projects')
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks?project=unknown_project`)
    expect(res.status).toBe(404)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
    expect(await res.json()).toEqual({
      error:
        "INVALID: unknown project 'unknown_project' (no projects defined; create one with create_project)"
    })
  })

  test('GET /api/task/:id maps a NOT_FOUND service error to 404', async () => {
    const spy = spyOn(srv.svc, 'getTaskView').mockReturnValue({
      ok: false,
      error: { code: 'NOT_FOUND', message: 'no such task' }
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/1`)
      expect(res.status).toBe(404)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(await res.json()).toEqual({ error: 'NOT_FOUND: no such task' })
    } finally {
      spy.mockRestore()
    }
  })

  test('GET /api/task/:id maps any other service error to 400', async () => {
    const spy = spyOn(srv.svc, 'getTaskView').mockReturnValue({
      ok: false,
      error: { code: 'INVALID', message: 'stubbed refusal' }
    })
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/1`)
      expect(res.status).toBe(400)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(await res.json()).toEqual({ error: 'INVALID: stubbed refusal' })
    } finally {
      spy.mockRestore()
    }
  })
})

describe('MCP schema guards (#431)', () => {
  let srv: TestServer
  let client: Client

  beforeEach(async () => {
    srv = startTestServer()
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`))
    client = new Client({ name: 'schema-guard-test', version: '1.0.0' })
    await client.connect(transport)
  })

  afterEach(async () => {
    try {
      await client.close()
    } catch {}
    srv.stop()
  })

  const taskCount = (): number =>
    (srv.db.query('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n

  const seedDeps = (count: number): number[] =>
    Array.from({ length: count }, (_, i) =>
      getId(srv.svc.createTask({ title: `Dep ${i}`, reporter: 'dev' }))
    )

  test('updated_since out of zod range is rejected by MCP layer', async () => {
    const tooHigh = await client.callTool({
      name: 'list_tasks',
      arguments: { updated_since: 8.64e15 + 1 }
    })
    expect(tooHigh.isError).toBe(true)

    const tooLow = await client.callTool({
      name: 'list_tasks',
      arguments: { updated_since: -8.64e15 - 1 }
    })
    expect(tooLow.isError).toBe(true)
  })

  test('updated_since 0 and in-range future are accepted by MCP layer', async () => {
    await client.callTool({
      name: 'create_task',
      arguments: { title: 'SinceTest', reporter: 'dev' }
    })
    const all = await client.callTool({
      name: 'list_tasks',
      arguments: { updated_since: 0, project: 'test' }
    })
    expect(textOf(all)).not.toBeNull()

    const future = await client.callTool({
      name: 'list_tasks',
      arguments: { updated_since: Date.now() + 60_000, project: 'test' }
    })
    expect(textOf(future)).toContain('0')
  })

  test('list_tasks status enum rejects an unknown status and accepts a valid one', async () => {
    const bad = await client.callTool({
      name: 'list_tasks',
      arguments: { status: 'invalid_status' }
    })
    expect(bad.isError).toBe(true)

    const good = await client.callTool({
      name: 'list_tasks',
      arguments: { status: 'queued', project: 'test' }
    })
    expect(good.isError).toBeUndefined()
  })

  test('create_task depends_on rejects zero or negative integers (#1705)', async () => {
    const zero = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Zero dep', reporter: 'dev', depends_on: [0], project: 'test' }
    })
    expect(zero.isError).toBe(true)

    const negative = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Negative dep', reporter: 'dev', depends_on: [-1], project: 'test' }
    })
    expect(negative.isError).toBe(true)

    const good = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'Valid dep',
        reporter: 'dev',
        depends_on: [getId(srv.svc.createTask({ title: 'Dep', reporter: 'dev' }))],
        project: 'test'
      }
    })
    expect(good.isError).toBeUndefined()
  })

  test('create_task refuses a description over the limit on the wire (#1857)', async () => {
    const before = taskCount()
    const res: any = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'Long description',
        reporter: 'dev',
        description: 'd'.repeat(MAX_DESCRIPTION_LENGTH + 1),
        project: 'test'
      }
    })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain(
      'Input validation error: Invalid arguments for tool create_task: description: INVALID: description too long'
    )
    expect(taskCount()).toBe(before)
  })

  test('claim_task refuses a lease_ttl_min above 1440 on the wire and accepts 1440 (#2243)', async () => {
    const id = getId(srv.svc.createTask({ title: 'Lease cap', reporter: 'dev' }))
    const tooHigh: any = await client.callTool({
      name: 'claim_task',
      arguments: { agent: 'tester', id: id, lease_ttl_min: 1441 }
    })
    expect(tooHigh.isError).toBe(true)
    expect(textOf(tooHigh)).toContain(
      'Input validation error: Invalid arguments for tool claim_task: lease_ttl_min: INVALID: lease_ttl_min too large'
    )
    const row = srv.db.query('SELECT status, assignee FROM tasks WHERE id = ?').get(id) as any
    expect(row).toMatchObject({ status: 'queued', assignee: null })

    const huge: any = await client.callTool({
      name: 'claim_task',
      arguments: { agent: 'tester', id: id, lease_ttl_min: Number.MAX_SAFE_INTEGER }
    })
    expect(huge.isError).toBe(true)
    expect(textOf(huge)).toContain(
      'Input validation error: Invalid arguments for tool claim_task: lease_ttl_min: INVALID: lease_ttl_min too large'
    )

    const atCap: any = await client.callTool({
      name: 'claim_task',
      arguments: { agent: 'tester', id: id, lease_ttl_min: 1440 }
    })
    expect(atCap.isError).toBeUndefined()
    expect(JSON.parse(textOf(atCap))).toMatchObject({ id, lease_ttl_min: 1440 })
  })

  test('create_task accepts a description exactly at the limit on the wire (#1857)', async () => {
    const res: any = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'At limit',
        reporter: 'dev',
        description: 'd'.repeat(MAX_DESCRIPTION_LENGTH),
        project: 'test'
      }
    })
    expect(res.isError).toBeUndefined()
    const id = JSON.parse(textOf(res)).id
    const row = srv.db.query('SELECT description FROM tasks WHERE id = ?').get(id) as any
    expect(row.description.length).toBe(MAX_DESCRIPTION_LENGTH)
  })

  test('create_task refuses a depends_on array over the limit on the wire (#1857)', async () => {
    const before = taskCount()
    const res: any = await client.callTool({
      name: 'create_task',
      arguments: {
        title: 'Too many deps',
        reporter: 'dev',
        depends_on: Array.from({ length: MAX_DEPENDS_ON + 1 }, (_, i) => 9000 + i),
        project: 'test'
      }
    })
    expect(res.isError).toBe(true)
    expect(textOf(res)).toContain(
      'Input validation error: Invalid arguments for tool create_task: depends_on: INVALID: depends_on too long'
    )
    expect(taskCount()).toBe(before)
  })

  test('create_task accepts a depends_on array exactly at the limit on the wire (#1857)', async () => {
    const deps = seedDeps(MAX_DEPENDS_ON)
    const res: any = await client.callTool({
      name: 'create_task',
      arguments: { title: 'Max deps', reporter: 'dev', depends_on: deps, project: 'test' }
    })
    expect(res.isError).toBeUndefined()
    const id = JSON.parse(textOf(res)).id
    const row = srv.db.query('SELECT depends_on FROM tasks WHERE id = ?').get(id) as any
    expect(JSON.parse(row.depends_on)).toEqual(deps)
  })

  // #1874: the advertised bound and the wire answer measure the same unit - Unicode code points.
  // zod v4 measures `maxLength` in code points and the guard measures the same way, so a
  // multi-byte string at the boundary is accepted by BOTH layers and one code point over is
  // refused by BOTH. Before the fix the guard counted UTF-16 units, so the schema accepted a
  // multi-byte description the guard refused.
  describe('the create_task string bounds count code points over the wire (#1874)', () => {
    const EMOJI = '\u{1F600}'
    const multiByte = (n: number): string => EMOJI.repeat(n)
    const codePoints = (value: string): number => [...value].length

    test('the advertised schema carries the code-point bounds', async () => {
      const listed = await client.listTools()
      const create = (listed.tools as any[]).find((t) => t.name === 'create_task')!
      const props = create.inputSchema.properties
      expect(props.title.maxLength).toBe(MAX_TITLE_LENGTH)
      expect(props.description.maxLength).toBe(MAX_DESCRIPTION_LENGTH)
    })

    test('a multi-byte description over the limit is refused with the SDK-wrapped text', async () => {
      const before = taskCount()
      const res: any = await client.callTool({
        name: 'create_task',
        arguments: {
          title: 'Long description',
          reporter: 'dev',
          description: multiByte(MAX_DESCRIPTION_LENGTH + 1),
          project: 'test'
        }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toBe(
        'Input validation error: Invalid arguments for tool create_task: description: INVALID: description too long'
      )
      expect(taskCount()).toBe(before)
    })

    test('a multi-byte title over the limit is refused with the SDK-wrapped text', async () => {
      const title = multiByte(MAX_TITLE_LENGTH + 1)
      const before = taskCount()
      const res: any = await client.callTool({
        name: 'create_task',
        arguments: { title, reporter: 'dev', project: 'test' }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toBe(
        'Input validation error: Invalid arguments for tool create_task: title: INVALID: title too long'
      )
      expect(taskCount()).toBe(before)
      expect(srv.svc.createTask({ title, reporter: 'dev' })).toEqual({
        ok: false,
        error: { code: 'INVALID', message: 'title too long' }
      })
    })

    test('the wire answer and the direct service answer differ only in the SDK wrapper', async () => {
      const description = multiByte(MAX_DESCRIPTION_LENGTH + 1)
      const wire: any = await client.callTool({
        name: 'create_task',
        arguments: { title: 'Direct', reporter: 'dev', description, project: 'test' }
      })
      expect(textOf(wire)).toBe(
        'Input validation error: Invalid arguments for tool create_task: description: INVALID: description too long'
      )
      expect(srv.svc.createTask({ title: 'Direct', reporter: 'dev', description })).toEqual({
        ok: false,
        error: { code: 'INVALID', message: 'description too long' }
      })
    })

    test('a multi-byte description exactly at the limit is accepted on the wire', async () => {
      const description = multiByte(MAX_DESCRIPTION_LENGTH)
      const res: any = await client.callTool({
        name: 'create_task',
        arguments: { title: 'At limit', reporter: 'dev', description, project: 'test' }
      })
      expect(res.isError).toBeUndefined()
      const id = JSON.parse(textOf(res)).id
      const row = srv.db.query('SELECT description FROM tasks WHERE id = ?').get(id) as any
      expect(codePoints(row.description)).toBe(MAX_DESCRIPTION_LENGTH)
    })

    test('a multi-byte title exactly at the limit is accepted on the wire', async () => {
      const title = multiByte(MAX_TITLE_LENGTH)
      const res: any = await client.callTool({
        name: 'create_task',
        arguments: { title, reporter: 'dev', project: 'test' }
      })
      expect(res.isError).toBeUndefined()
      const id = JSON.parse(textOf(res)).id
      const row = srv.db.query('SELECT title FROM tasks WHERE id = ?').get(id) as any
      expect(codePoints(row.title)).toBe(MAX_TITLE_LENGTH)
    })

    // #1880: `reporter` and `assignee` are the last two string fields the guard bounds, and the
    // advertised schema now carries their bound too. Over the wire that changes the ANSWER: the
    // schema refuses first, so the refusal arrives SDK-wrapped, while a direct service call still
    // sees the bare INVALID string.
    describe('the actor names carry the advertised bound over the wire (#1880)', () => {
      const storeCounts = (): { tasks: number; audit: number; comments: number } => {
        const count = (table: string) =>
          (srv.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
        return { tasks: count('tasks'), audit: count('audit_log'), comments: count('comments') }
      }

      test('the advertised schema carries the reporter and assignee bounds', async () => {
        const listed = await client.listTools()
        const create = (listed.tools as any[]).find((t) => t.name === 'create_task')!
        const props = create.inputSchema.properties
        expect(props.reporter.maxLength).toBe(MAX_AGENT_LENGTH)
        expect(props.assignee.maxLength).toBe(MAX_AGENT_LENGTH)
      })

      test('a multi-byte reporter over the limit is refused with the SDK-wrapped text', async () => {
        const reporter = multiByte(MAX_AGENT_LENGTH + 1)
        const before = storeCounts()
        const res: any = await client.callTool({
          name: 'create_task',
          arguments: { title: 'Long reporter', reporter, project: 'test' }
        })
        expect(res.isError).toBe(true)
        expect(textOf(res)).toBe(
          'Input validation error: Invalid arguments for tool create_task: reporter: INVALID: reporter too long'
        )
        expect(storeCounts()).toEqual(before)
        expect(srv.svc.createTask({ title: 'Long reporter', reporter })).toEqual({
          ok: false,
          error: { code: 'INVALID', message: 'reporter too long' }
        })
      })

      test('a multi-byte reporter exactly at the limit is accepted on the wire', async () => {
        const reporter = multiByte(MAX_AGENT_LENGTH)
        const res: any = await client.callTool({
          name: 'create_task',
          arguments: { title: 'Reporter at limit', reporter, project: 'test' }
        })
        expect(res.isError).toBeUndefined()
        const id = JSON.parse(textOf(res)).id
        const row = srv.db.query('SELECT reporter FROM tasks WHERE id = ?').get(id) as any
        expect(codePoints(row.reporter)).toBe(MAX_AGENT_LENGTH)
      })

      test('a multi-byte assignee over the limit is refused with the SDK-wrapped text', async () => {
        const assignee = multiByte(MAX_AGENT_LENGTH + 1)
        const before = storeCounts()
        const res: any = await client.callTool({
          name: 'create_task',
          arguments: { title: 'Long assignee', reporter: 'dev', assignee, project: 'test' }
        })
        expect(res.isError).toBe(true)
        expect(textOf(res)).toBe(
          'Input validation error: Invalid arguments for tool create_task: assignee: INVALID: assignee too long'
        )
        expect(storeCounts()).toEqual(before)
        expect(srv.svc.createTask({ title: 'Long assignee', reporter: 'dev', assignee })).toEqual({
          ok: false,
          error: { code: 'INVALID', message: 'assignee too long' }
        })
      })

      test('an in-bounds assignee is refused by the guard, not by the schema', async () => {
        const before = storeCounts()
        const res: any = await client.callTool({
          name: 'create_task',
          arguments: { title: 'Assignee', reporter: 'dev', assignee: 'boss', project: 'test' }
        })
        expect(res.isError).toBe(true)
        expect(textOf(res)).toBe(
          'INVALID: assignee is refused at creation: a task holds a lease only from in_progress'
        )
        expect(storeCounts()).toEqual(before)
      })

      test('an assignee of exactly MAX_AGENT_LENGTH code points reaches the guard refusal', async () => {
        const assignee = multiByte(MAX_AGENT_LENGTH)
        const res: any = await client.callTool({
          name: 'create_task',
          arguments: { title: 'Assignee at limit', reporter: 'dev', assignee, project: 'test' }
        })
        expect(res.isError).toBe(true)
        expect(textOf(res)).toBe(
          'INVALID: assignee is refused at creation: a task holds a lease only from in_progress'
        )
      })
    })
  })
})

describe('argument contract over MCP (F1 #1040)', () => {
  let srv: TestServer
  let client: Client

  beforeEach(async () => {
    srv = startTestServer()
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`))
    client = new Client({ name: 'arg-contract-test', version: '1.0.0' })
    await client.connect(transport)
  })

  afterEach(async () => {
    try {
      await client.close()
    } catch {}
    srv.stop()
  })

  function storeSnapshot() {
    return {
      tasks: srv.db
        .query(
          'SELECT id, status, version, assignee, attempts, lease_expires_at FROM tasks ORDER BY id'
        )
        .all(),
      audit: srv.db.query('SELECT id, task_id, agent, action FROM audit_log ORDER BY id').all(),
      comments: srv.db.query('SELECT id, task_id, content FROM comments ORDER BY id').all()
    }
  }

  describe('claim_task by id', () => {
    test('id claims that task over the wire', async () => {
      const target = getId(
        srv.svc.createTask({ title: 'Canonical', reporter: 'dev', priority: 'p0' })
      )
      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: target }
      })
      expect(JSON.parse(textOf(res)).id).toBe(target)
    })

    test('{id} only claims the target and never auto-picks the p0 bait', async () => {
      const bait = getId(
        srv.svc.createTask({ title: 'Auto-pick bait', reporter: 'dev', priority: 'p0' })
      )
      const target = getId(
        srv.svc.createTask({ title: 'Explicit target', reporter: 'dev', priority: 'p3' })
      )

      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: target }
      })
      expect(JSON.parse(textOf(res)).id).toBe(target)

      const rows = srv.db
        .query('SELECT id, status, assignee, lease_expires_at FROM tasks WHERE id IN (?, ?)')
        .all(bait, target) as any[]
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.get(target)).toMatchObject({ status: 'in_progress', assignee: 'tester' })
      expect(byId.get(bait)).toMatchObject({
        status: 'queued',
        assignee: null,
        lease_expires_at: null
      })

      const queue = textOf(
        await client.callTool({ name: 'list_queue', arguments: { project: 'test' } })
      )
      expect(queue).toContain(`${bait}|p0|Auto-pick bait`)
      expect(queue).not.toContain(`${target}|`)
    })

    test('the removed task_id key is an unknown argument and claims nothing', async () => {
      const bait = getId(srv.svc.createTask({ title: 'Bait', reporter: 'dev', priority: 'p0' }))
      const target = getId(
        srv.svc.createTask({ title: 'Stale caller', reporter: 'dev', priority: 'p3' })
      )
      const before = storeSnapshot()

      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', task_id: target }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toBe(
        'INVALID: unknown argument task_id on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
      )
      expect(storeSnapshot()).toEqual(before)
      expect(
        (srv.db.query('SELECT status FROM tasks WHERE id = ?').get(target) as any).status
      ).toBe('queued')
      expect((srv.db.query('SELECT status FROM tasks WHERE id = ?').get(bait) as any).status).toBe(
        'queued'
      )
    })
  })

  describe('unknown-argument rejection', () => {
    test('claim_task with a bogus key is rejected and the task stays claimable', async () => {
      const target = getId(
        srv.svc.createTask({ title: 'Intended', reporter: 'dev', priority: 'p0' })
      )

      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: target, bogus: 1 }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain('INVALID: unknown argument bogus')

      const queue = textOf(
        await client.callTool({ name: 'list_queue', arguments: { project: 'test' } })
      )
      expect(queue).toContain(`${target}|p0|Intended`)

      const claim: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: target }
      })
      expect(JSON.parse(textOf(claim)).id).toBe(target)
    })

    test('get_task with a bogus key is rejected (rejection is global, not claim_task-specific)', async () => {
      const id = getId(srv.svc.createTask({ title: 'Read', reporter: 'dev' }))
      const res: any = await client.callTool({ name: 'get_task', arguments: { id, field: 'x' } })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toBe(
        'INVALID: unknown argument field on get_task (accepted: fields, id, max_field_chars)'
      )
    })

    test('every one of the 14 tools rejects an unknown key, and the accepted list matches tools/list', async () => {
      const id = getId(srv.svc.createTask({ title: 'Base', reporter: 'dev', priority: 'p0' }))
      const version = getVersion(srv.db, id)
      const listed = await client.listTools()
      const schemas = new Map<string, any>(
        (listed.tools as any[]).map((t) => [t.name, t.inputSchema as any])
      )
      expect(schemas.size).toBe(14)

      const calls: Array<[string, Record<string, unknown>]> = [
        ['create_task', { title: 'Nope', reporter: 'dev', bogus: 1 }],
        ['get_task', { id, bogus: 1 }],
        ['list_tasks', { bogus: 1 }],
        ['claim_task', { agent: 'tester', bogus: 1 }],
        ['update_status', { id, agent: 'tester', status: 'review', version, bogus: 1 }],
        ['update_task', { id, agent: 'tester', title: 'nope', bogus: 1 }],
        ['list_queue', { bogus: 1 }],
        ['add_comment', { id, agent: 'tester', content: 'nope', bogus: 1 }],
        ['get_timeline', { id, bogus: 1 }],
        ['get_template', { name: 'task', bogus: 1 }],
        ['create_project', { folder_path: '/tmp/nope', bogus: 1 }],
        ['list_projects', { bogus: 1 }],
        ['update_project', { project: 'test', bogus: 1 }],
        ['delete_project', { project: 'test', bogus: 1 }]
      ]
      expect(calls.length).toBe(14)

      const before = storeSnapshot()
      for (const [tool, args] of calls) {
        const schema = schemas.get(tool)!
        const accepted = Object.keys(schema.properties ?? {})
          .sort()
          .join(', ')
        const res: any = await client.callTool({ name: tool, arguments: args })
        expect(`${tool}: ${res.isError}`).toBe(`${tool}: true`)
        expect(`${tool}: ${textOf(res)}`).toBe(
          `${tool}: INVALID: unknown argument bogus on ${tool} (accepted: ${accepted})`
        )
      }
      expect(storeSnapshot()).toEqual(before)
    })
  })

  describe('advertised schema (R7 guard against a later .strict() "fix")', () => {
    test('no tool advertises additionalProperties: false, all 14 advertise it', async () => {
      const listed = await client.listTools()
      const tools = listed.tools as any[]
      expect(tools.length).toBe(14)
      for (const t of tools) {
        expect(`${t.name}:${JSON.stringify(t.inputSchema.additionalProperties)}`).toBe(
          `${t.name}:{}`
        )
        expect(`${t.name}:${t.inputSchema.additionalProperties}`).not.toBe(`${t.name}:false`)
      }
    })

    test('claim_task advertises id as the only task-id argument (#2906)', async () => {
      const listed = await client.listTools()
      const claim = (listed.tools as any[]).find((t) => t.name === 'claim_task')!
      const props = claim.inputSchema.properties
      expect(Object.keys(props).sort()).toEqual([
        'agent',
        'fields',
        'id',
        'lease_ttl_min',
        'max_field_chars',
        'project'
      ])
      expect(props.task_id).toBeUndefined()
    })

    test('update_status advertises renew and reset_attempts as booleans', async () => {
      const listed = await client.listTools()
      const update = (listed.tools as any[]).find((t) => t.name === 'update_status')!
      const props = update.inputSchema.properties
      expect(Object.keys(props).sort()).toEqual([
        'agent',
        'comment',
        'id',
        'renew',
        'reset_attempts',
        'status',
        'version'
      ])
      expect(props.renew.type).toBe('boolean')
      expect(props.reset_attempts.type).toBe('boolean')
    })

    test('the actor and comment bounds are advertised on every schema that carries them', async () => {
      const listed = await client.listTools()
      const tools = new Map((listed.tools as any[]).map((t) => [t.name, t]))
      for (const name of ['claim_task', 'update_status', 'add_comment']) {
        expect((tools.get(name)!.inputSchema.properties as any).agent.maxLength).toBe(
          MAX_AGENT_LENGTH
        )
      }
      expect((tools.get('update_status')!.inputSchema.properties as any).comment.maxLength).toBe(
        MAX_CONTENT_LENGTH
      )
      const addComment = tools.get('add_comment')!.inputSchema.properties as any
      for (const key of ['content', 'text', 'comment']) {
        expect(addComment[key].maxLength).toBe(MAX_CONTENT_LENGTH)
      }
    })

    test('list_tasks ids are positive integers on the wire', async () => {
      const res: any = await client.callTool({ name: 'list_tasks', arguments: { ids: [0] } })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain('Invalid arguments for tool list_tasks')
    })
  })

  describe('renew / reset_attempts over the wire (F2 #1065 + F3 #1066)', () => {
    async function claimOverWire(title: string): Promise<number> {
      const id = getId(srv.svc.createTask({ title, reporter: 'dev', priority: 'p0' }))
      const claim = JSON.parse(
        textOf(
          await client.callTool({ name: 'claim_task', arguments: { agent: 'tester', id: id } })
        )
      )
      expect(claim.id).toBe(id)
      return id
    }

    test('a heartbeat over MCP re-arms the lease and bumps the version', async () => {
      const id = await claimOverWire('Wire')
      const version = getVersion(srv.db, id)

      const res = JSON.parse(
        textOf(
          await client.callTool({
            name: 'update_status',
            arguments: { id, agent: 'tester', status: 'in_progress', renew: true, version }
          })
        )
      )
      expect(res).toEqual({ id, status: 'in_progress', version: version + 1 })
      const row = srv.db
        .query('SELECT lease_expires_at, attempts, assignee FROM tasks WHERE id = ?')
        .get(id) as any
      expect(row.lease_expires_at).not.toBeNull()
      expect(row.attempts).toBe(0)
      expect(row.assignee).toBe('tester')
    })

    test('a refund over MCP echoes attempts and refunds the row', async () => {
      const id = getId(
        srv.svc.createTask({ title: 'Wire refund', reporter: 'dev', priority: 'p0' })
      )
      await client.callTool({ name: 'claim_task', arguments: { agent: 'tester', id: id } })
      srv.db.run('UPDATE tasks SET attempts = 3 WHERE id = ?', [id])

      const res = JSON.parse(
        textOf(
          await client.callTool({
            name: 'update_status',
            arguments: {
              id,
              agent: 'tester',
              status: 'blocked',
              version: getVersion(srv.db, id),
              reset_attempts: true,
              comment: 'spent on accidental claims'
            }
          })
        )
      )
      expect(res.attempts).toBe(0)
      const row = srv.db
        .query('SELECT attempts, max_attempts FROM tasks WHERE id = ?')
        .get(id) as any
      expect(row.attempts).toBe(0)
      expect(row.max_attempts).toBe(3)
    })

    test('a non-boolean renew is a schema validation error and changes nothing', async () => {
      const id = getId(srv.svc.createTask({ title: 'Type', reporter: 'dev', priority: 'p0' }))
      await client.callTool({ name: 'claim_task', arguments: { agent: 'tester', id: id } })
      const before = storeSnapshot()

      const res: any = await client.callTool({
        name: 'update_status',
        arguments: {
          id,
          agent: 'tester',
          status: 'in_progress',
          version: getVersion(srv.db, id),
          renew: 'yes'
        }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain('renew: Invalid input: expected boolean, received string')
      expect(storeSnapshot()).toEqual(before)
    })

    test('a non-boolean reset_attempts is a schema validation error and changes nothing', async () => {
      const id = getId(srv.svc.createTask({ title: 'Type2', reporter: 'dev', priority: 'p0' }))
      await client.callTool({ name: 'claim_task', arguments: { agent: 'tester', id: id } })
      const before = storeSnapshot()

      const res: any = await client.callTool({
        name: 'update_status',
        arguments: {
          id,
          agent: 'tester',
          status: 'blocked',
          version: getVersion(srv.db, id),
          reset_attempts: 1,
          comment: 'x'
        }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).toContain(
        'reset_attempts: Invalid input: expected boolean, received number'
      )
      expect(storeSnapshot()).toEqual(before)
    })
  })

  describe('id 0 must not auto-pick', () => {
    test('claim_task with id 0 is a range error and claims nothing', async () => {
      const bait = getId(srv.svc.createTask({ title: 'Bait', reporter: 'dev', priority: 'p0' }))
      const before = storeSnapshot()

      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: 0 }
      })
      expect(res.isError).toBe(true)
      expect(textOf(res)).not.toContain('INTERNAL')
      expect(storeSnapshot()).toEqual(before)
      expect((srv.db.query('SELECT status FROM tasks WHERE id = ?').get(bait) as any).status).toBe(
        'queued'
      )
    })

    test('claim_task with id 0 is rejected and claims nothing', async () => {
      const bait = getId(srv.svc.createTask({ title: 'Bait', reporter: 'dev', priority: 'p0' }))
      const res: any = await client.callTool({
        name: 'claim_task',
        arguments: { agent: 'tester', id: 0 }
      })
      expect(res.isError).toBe(true)
      expect((srv.db.query('SELECT status FROM tasks WHERE id = ?').get(bait) as any).status).toBe(
        'queued'
      )
    })
  })
})

describe('CORS on /api/* (#1704)', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  test('GET /api/tasks without an Origin carries no Access-Control-Allow-Origin', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/tasks?project=${TEST_PROJECT_SLUG}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('GET /api/task/:id without an Origin carries no Access-Control-Allow-Origin', async () => {
    const id = getId(srv.svc.createTask({ title: 'CORS task', reporter: 'dev' }))
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('an /api error response without an Origin carries no CORS header', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/task/99999`)
    expect(res.status).toBe(404)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('OPTIONS preflight on /api/tasks and /api/task/:id → 204 with CORS headers', async () => {
    for (const path of ['/api/tasks', '/api/task/1']) {
      const res = await fetch(`http://127.0.0.1:${srv.port}${path}`, {
        method: 'OPTIONS',
        headers: {
          origin: 'http://localhost:5173',
          'access-control-request-method': 'GET'
        }
      })
      expect(`${path}: ${res.status}`).toBe(`${path}: 204`)
      expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
      expect(res.headers.get('access-control-allow-methods')).toContain('GET')
      expect(res.headers.get('access-control-allow-headers')).toContain('Content-Type')
    }
  })
})

describe('request body size limit (#1704)', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  test('oversized POST /mcp body → 413', async () => {
    const big = 'x'.repeat(DEFAULT_HTTP_MAX_BODY_BYTES + 1)
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big
    })
    expect(res.status).toBe(413)
    await res.text()
  })

  test('a body under the cap is processed normally (no 413)', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _pad: 'x'.repeat(DEFAULT_HTTP_MAX_BODY_BYTES - 512) }
    })
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(
      DEFAULT_HTTP_MAX_BODY_BYTES
    )
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('Mcp-Session-Id')
  })

  test('readBodyWithLimit assembles a chunked body within the cap', async () => {
    const req = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":'))
          controller.enqueue(new TextEncoder().encode('1}'))
          controller.close()
        }
      })
    })
    const result = await readBodyWithLimit(req, 1024)
    expect(result).toEqual({ body: '{"a":1}', oversized: false })
  })

  test('readBodyWithLimit abandons a chunked body once it crosses the cap, without Content-Length', async () => {
    const req = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64))
          controller.enqueue(new Uint8Array(64))
          controller.close()
        }
      })
    })
    expect(req.headers.get('content-length')).toBeNull()
    const result = await readBodyWithLimit(req, 100)
    expect(result).toEqual({ body: '', oversized: true })
  })

  test('readBodyWithLimit rejects a declared Content-Length over the cap without reading the body', async () => {
    // The body is only 3 bytes, so the streaming loop can never cross the 1024-byte cap: the test
    // fails if the declared Content-Length fast path is removed.
    const req = new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'content-length': '9999' },
      body: 'abc'
    })
    expect(req.headers.get('content-length')).toBe('9999')
    const result = await readBodyWithLimit(req, 1024)
    expect(result).toEqual({ body: '', oversized: true })
  })

  test('a session-bearing POST /mcp over the cap → 413', async () => {
    // The peek only runs on a sessionless POST, so the cap on this path is the transport's own
    // maxRequestBodySize. Without it the SDK default (4 MiB) applies and this returns 200.
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`))
    const client = new Client({ name: 'cap-session-test', version: '1.0.0' })
    await client.connect(transport)
    const sessionId = transport.sessionId
    expect(sessionId).toBeDefined()

    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: { _pad: 'x'.repeat(DEFAULT_HTTP_MAX_BODY_BYTES) }
    })
    expect(new TextEncoder().encode(big).byteLength).toBeGreaterThan(DEFAULT_HTTP_MAX_BODY_BYTES)
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId as string
      },
      body: big
    })
    expect(res.status).toBe(413)
    await res.text()
    await client.close()
  })

  test('a session-bearing POST /mcp under the cap is processed normally', async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${srv.port}/mcp`))
    const client = new Client({ name: 'cap-session-ok', version: '1.0.0' })
    await client.connect(transport)
    const sessionId = transport.sessionId as string

    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    })
    expect(res.status).toBe(200)
    await res.text()
    await client.close()
  })

  test('/mcp responses carry no CORS headers', async () => {
    // /mcp is an agent-to-server channel; only /api/* is cross-origin callable. A future global
    // withCors would slip through if nothing pins this.
    const sessionless = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(sessionless.status).toBe(400)

    const oversized = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(DEFAULT_HTTP_MAX_BODY_BYTES + 1)
    })
    expect(oversized.status).toBe(413)

    for (const res of [sessionless, oversized]) {
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(res.headers.get('access-control-allow-methods')).toBeNull()
      expect(res.headers.get('access-control-allow-headers')).toBeNull()
      await res.text()
    }
  })
})

describe('Host and Origin guard (#2738)', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })

  const expectNoCors = (res: RawResponse) => {
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    expect(res.headers['access-control-allow-methods']).toBeUndefined()
    expect(res.headers['access-control-allow-headers']).toBeUndefined()
    expect(res.headers['access-control-allow-credentials']).toBeUndefined()
  }

  test('a loopback Host passes port-agnostically', async () => {
    const res = await rawHttp(srv.port, '/health', { headers: { host: `localhost:${srv.port}` } })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ ok: true, version: VERSION })
  })

  test('a disallowed Host on /health is 403 with the guard body and no session header', async () => {
    const res = await rawHttp(srv.port, '/health', { headers: { host: 'evil.example' } })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'FORBIDDEN: invalid host' })
    expect(res.headers['mcp-session-id']).toBeUndefined()
    expectNoCors(res)
  })

  test('a disallowed Host on /api is 403 with the guard body, no CORS and no session', async () => {
    const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: 'evil.example' }
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'FORBIDDEN: invalid host' })
    expect(res.headers['mcp-session-id']).toBeUndefined()
    expectNoCors(res)
  })

  test('a disallowed Origin on /api is 403 with the guard body and no ACAO', async () => {
    const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: LOCAL_HOST, origin: 'https://evil.example' }
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'FORBIDDEN: invalid origin' })
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('the null Origin is rejected on /api', async () => {
    const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: LOCAL_HOST, origin: 'null' }
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'FORBIDDEN: invalid origin' })
  })

  test('a missing Origin passes and carries no ACAO', async () => {
    const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: LOCAL_HOST }
    })
    expect(res.status).toBe(200)
    expect(res.headers.vary).toBe('Origin')
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    expect(res.headers['access-control-allow-credentials']).toBeUndefined()
  })

  test('an allowed Origin is echoed verbatim with Vary: Origin', async () => {
    const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: LOCAL_HOST, origin: LOCALHOST_ORIGIN }
    })
    expect(res.status).toBe(200)
    expect(res.headers.vary).toBe('Origin')
    expect(res.headers['access-control-allow-origin']).toBe(LOCALHOST_ORIGIN)
    expect(res.headers['access-control-allow-origin']).not.toBe('*')
    expect(res.headers['access-control-allow-credentials']).toBeUndefined()
    expect(res.headers['access-control-allow-methods']).toBe('GET, OPTIONS')
    expect(res.headers['access-control-allow-headers']).toBe('Content-Type')
  })

  test('an allowed Origin is echoed on an /api error response too', async () => {
    const res = await rawHttp(srv.port, '/api/task/99999', {
      headers: { host: LOCAL_HOST, origin: LOCALHOST_ORIGIN }
    })
    expect(res.status).toBe(404)
    expect(res.headers.vary).toBe('Origin')
    expect(res.headers['access-control-allow-origin']).toBe(LOCALHOST_ORIGIN)
  })

  test('a preflight for an allowed Origin is 204 with the echo and no body', async () => {
    const res = await rawHttp(srv.port, '/api/tasks', {
      method: 'OPTIONS',
      headers: {
        host: LOCAL_HOST,
        origin: LOCALHOST_ORIGIN,
        'access-control-request-method': 'GET'
      }
    })
    expect(res.status).toBe(204)
    expect(res.body).toBe('')
    expect(res.headers.vary).toBe('Origin')
    expect(res.headers['access-control-allow-origin']).toBe(LOCALHOST_ORIGIN)
    expect(res.headers['access-control-allow-methods']).toBe('GET, OPTIONS')
    expect(res.headers['access-control-allow-headers']).toBe('Content-Type')
    expect(res.headers['access-control-allow-credentials']).toBeUndefined()
  })

  test('a preflight for a disallowed Origin is 403 with no ACAO', async () => {
    const res = await rawHttp(srv.port, '/api/tasks', {
      method: 'OPTIONS',
      headers: {
        host: LOCAL_HOST,
        origin: 'https://evil.example',
        'access-control-request-method': 'GET'
      }
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({ error: 'FORBIDDEN: invalid origin' })
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  // Exact hostname equality, not a prefix or substring test: every value below carries a loopback
  // name or address but resolves elsewhere, so a loosened matcher would admit it.
  test('a Host that only shares a loopback prefix is 403', async () => {
    const rejectedHosts = [
      'localhost.evil.example',
      '127.0.0.1.nip.io',
      'localhost@evil.com',
      '[::1]:80@evil.com',
      '[::1].evil.example'
    ]
    for (const host of rejectedHosts) {
      const res = await rawHttp(srv.port, '/health', { headers: { host } })
      expect(`${host}: ${res.status}`).toBe(`${host}: 403`)
      expect(`${host}: ${JSON.stringify(jsonBody(res))}`).toBe(
        `${host}: ${JSON.stringify({ error: 'FORBIDDEN: invalid host' })}`
      )
      expectNoCors(res)
    }
  })

  test('the null Origin, a wildcard Origin and a loopback-prefixed Origin are 403 on /api', async () => {
    for (const origin of ['null', 'https://*', 'http://localhost.evil.example']) {
      const res = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin }
      })
      expect(`${origin}: ${res.status}`).toBe(`${origin}: 403`)
      expect(`${origin}: ${JSON.stringify(jsonBody(res))}`).toBe(
        `${origin}: ${JSON.stringify({ error: 'FORBIDDEN: invalid origin' })}`
      )
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
    }
  })

  test('/mcp answers the null Origin, a wildcard Origin and a loopback-prefixed Origin with 403', async () => {
    const rejectedOrigins: Array<[string, string]> = [
      ['null', 'Invalid Origin header: null'],
      ['https://*', 'Invalid Origin: *'],
      ['http://localhost.evil.example', 'Invalid Origin: localhost.evil.example']
    ]
    for (const [origin, message] of rejectedOrigins) {
      const res = await rawHttp(srv.port, '/mcp', {
        method: 'POST',
        headers: { host: LOCAL_HOST, origin, 'content-type': 'application/json' },
        body: MCP_INITIALIZE
      })
      expect(`${origin}: ${res.status}`).toBe(`${origin}: 403`)
      expect(jsonBody(res)).toEqual({
        jsonrpc: '2.0',
        error: { code: -32000, message },
        id: null
      })
      expectNoCors(res)
    }
  })

  test('configured http://* and https://* origins are dropped and widen nothing', async () => {
    const wildcarded = startTestServer({ allowedOrigins: ['http://*', 'https://*'] })
    try {
      const header = await rawHttp(wildcarded.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin: 'https://*' }
      })
      expect(header.status).toBe(403)

      const site = await rawHttp(wildcarded.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin: 'https://evil.example' }
      })
      expect(site.status).toBe(403)
      expect(site.headers['access-control-allow-origin']).toBeUndefined()

      const loopback = await rawHttp(wildcarded.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin: LOCALHOST_ORIGIN }
      })
      expect(loopback.status).toBe(200)
      expect(loopback.headers['access-control-allow-origin']).toBe(LOCALHOST_ORIGIN)
    } finally {
      wildcarded.stop()
    }
  })

  test('an IPv6 loopback Host is admitted with a port and bare', async () => {
    const withPort = await rawHttp(srv.port, '/health', {
      headers: { host: `[::1]:${srv.port}` }
    })
    expect(withPort.status).toBe(200)
    expect(jsonBody(withPort)).toEqual({ ok: true, version: VERSION })

    const bare = await rawHttp(srv.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
      headers: { host: '[::1]', origin: 'http://[::1]:5173' }
    })
    expect(bare.status).toBe(200)
    expect(bare.headers['access-control-allow-origin']).toBe('http://[::1]:5173')
  })

  test('/mcp answers a disallowed Host with the SDK JSON-RPC body and no CORS headers', async () => {
    const res = await rawHttp(srv.port, '/mcp', {
      method: 'POST',
      headers: { host: 'evil.example', 'content-type': 'application/json' },
      body: MCP_INITIALIZE
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Invalid Host: evil.example' },
      id: null
    })
    expect(res.headers['mcp-session-id']).toBeUndefined()
    expectNoCors(res)
    expect(res.headers.vary).toBeUndefined()
  })

  test('/mcp answers a disallowed Origin with the SDK JSON-RPC body and no CORS headers', async () => {
    const res = await rawHttp(srv.port, '/mcp', {
      method: 'POST',
      headers: {
        host: LOCAL_HOST,
        origin: 'https://evil.example',
        'content-type': 'application/json'
      },
      body: MCP_INITIALIZE
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Invalid Origin: evil.example' },
      id: null
    })
    expectNoCors(res)
  })

  test('/mcp responses carry no CORS headers for an allowed Origin either', async () => {
    const res = await rawHttp(srv.port, '/mcp', {
      method: 'POST',
      headers: {
        host: LOCAL_HOST,
        origin: LOCALHOST_ORIGIN,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(res.status).toBe(400)
    expectNoCors(res)
  })

  test('the guard runs before body reading: an oversized POST from a rejected Host is 403, not 413', async () => {
    const res = await rawHttp(srv.port, '/mcp', {
      method: 'POST',
      headers: { host: 'evil.example', 'content-type': 'application/json' },
      body: 'x'.repeat(DEFAULT_HTTP_MAX_BODY_BYTES + 1)
    })
    expect(res.status).toBe(403)
    expect(jsonBody(res)).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Invalid Host: evil.example' },
      id: null
    })
    expect(res.headers['mcp-session-id']).toBeUndefined()
  })

  test('the guard runs before session reservation: a rejected initialize consumes no slot', async () => {
    const limited = startTestServer({ maxSessions: 1 })
    try {
      const rejected = await rawHttp(limited.port, '/mcp', {
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json' },
        body: MCP_INITIALIZE
      })
      expect(rejected.status).toBe(403)
      expect(rejected.headers['mcp-session-id']).toBeUndefined()

      const transport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${limited.port}/mcp`)
      )
      const client = new Client({ name: 'slot-test', version: '1.0.0' })
      await client.connect(transport)
      try {
        expect(transport.sessionId).toBeDefined()
      } finally {
        await client.close()
      }
    } finally {
      limited.stop()
    }
  })

  test('an allowedHosts entry accepts that Host and keeps the rest rejected', async () => {
    const allowlisted = startTestServer({ allowedHosts: ['ziptask.example'] })
    try {
      const accepted = await rawHttp(allowlisted.port, '/health', {
        headers: { host: 'ziptask.example:9999' }
      })
      expect(accepted.status).toBe(200)
      const rejected = await rawHttp(allowlisted.port, '/health', {
        headers: { host: 'other.example' }
      })
      expect(rejected.status).toBe(403)
      expect(jsonBody(rejected)).toEqual({ error: 'FORBIDDEN: invalid host' })
    } finally {
      allowlisted.stop()
    }
  })

  test('an allowedOrigins entry is echoed and not widened by wildcards', async () => {
    const allowlisted = startTestServer({ allowedOrigins: ['https://app.example.com'] })
    try {
      const accepted = await rawHttp(allowlisted.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin: 'https://app.example.com:8443' }
      })
      expect(accepted.status).toBe(200)
      expect(accepted.headers['access-control-allow-origin']).toBe('https://app.example.com:8443')

      const rejected = await rawHttp(allowlisted.port, `/api/tasks?project=${TEST_PROJECT_SLUG}`, {
        headers: { host: LOCAL_HOST, origin: 'https://other.example' }
      })
      expect(rejected.status).toBe(403)
      expect(rejected.headers['access-control-allow-origin']).toBeUndefined()
    } finally {
      allowlisted.stop()
    }
  })
})

describe('non-loopback bind refusal (#2738)', () => {
  test('startHttp refuses a non-loopback host without a list or an opt-in', () => {
    let message = ''
    try {
      startTestServer({ host: '192.168.1.93' })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain("refusing to bind non-loopback host '192.168.1.93'")
    expect(message).toContain('http.allowedHosts')
    expect(message).toContain('["192.168.1.93"]')
    expect(message).toContain('http.allowNonLoopbackBind: true')
  })

  test('allowNonLoopbackBind:true starts the server without widening the Host allowlist', async () => {
    const bound = startTestServer({ host: '0.0.0.0', allowNonLoopbackBind: true })
    try {
      const loopback = await rawHttp(bound.port, '/health', { headers: { host: LOCAL_HOST } })
      expect(loopback.status).toBe(200)
      const lan = await rawHttp(bound.port, '/health', { headers: { host: '192.168.1.93' } })
      expect(lan.status).toBe(403)
      expect(jsonBody(lan)).toEqual({ error: 'FORBIDDEN: invalid host' })
    } finally {
      bound.stop()
    }
  })

  test('an explicit allowedHosts entry lets the server start and accepts that Host', async () => {
    const bound = startTestServer({ host: '0.0.0.0', allowedHosts: ['ziptask.example'] })
    try {
      const accepted = await rawHttp(bound.port, '/health', {
        headers: { host: 'ziptask.example:8080' }
      })
      expect(accepted.status).toBe(200)
      const lan = await rawHttp(bound.port, '/health', { headers: { host: '192.168.1.93' } })
      expect(lan.status).toBe(403)
    } finally {
      bound.stop()
    }
  })
})

const LIFECYCLE_FIXTURE_DIR = join('/tmp/opencode', `server-http-lifecycle-${process.pid}`)

// Signal handling is process-wide and its handler ends in process.exit, so the lifecycle cases run
// in a child: the listener pair, both hooks and the exit call are observed without touching the
// test runner's own state. The fixtures import the source by absolute path, so nothing is added to
// the repo for them.
function runFixture(name: string, source: string) {
  mkdirSync(LIFECYCLE_FIXTURE_DIR, { recursive: true })
  const path = join(LIFECYCLE_FIXTURE_DIR, name)
  writeFileSync(path, source)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('ZIPTASK_')) env[key] = value
  }
  return spawnSync(process.execPath, ['run', path, import.meta.dir], {
    env,
    timeout: 15_000,
    encoding: 'utf8'
  })
}

function fixtureResult(run: ReturnType<typeof runFixture>): any {
  const line = (run.stdout ?? '').split('\n').find((entry) => entry.startsWith('RESULT '))
  if (line === undefined) {
    throw new Error(
      `fixture produced no RESULT line (status=${run.status}, signal=${run.signal}, error=${run.error?.message})\nstdout: ${run.stdout}\nstderr: ${run.stderr}`
    )
  }
  return JSON.parse(line.slice('RESULT '.length))
}

const SIGNAL_FIXTURE = `
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const srcDir = process.argv[2]
const load = (file) => import(pathToFileURL(join(srcDir, file)).href)
const { startHttp } = await load('server.ts')
const { createTestDb, closeTestDb } = await load('test-context.ts')
const { TaskRepo } = await load('db/repo.ts')
const { TaskService } = await load('core/service.ts')
const { createLogger } = await load('logger.ts')

const db = createTestDb()
const svc = new TaskService(new TaskRepo(db), { leaseTtlMin: 15, scope: 'test' })
const logger = createLogger('fixture', 'off')
const events = []
const servers = ['a', 'b'].map((tag) =>
  startHttp({ svc, port: 0, host: '127.0.0.1', logger, onShutdown: () => events.push(tag) })
)
const counts = { sigint: process.listenerCount('SIGINT'), sigterm: process.listenerCount('SIGTERM') }
const realExit = process.exit.bind(process)
const exits = []
process.exit = (code) => {
  exits.push(code)
}
for (const listener of process.listeners('SIGTERM')) listener('SIGTERM')
const after = {
  sigint: process.listenerCount('SIGINT'),
  sigterm: process.listenerCount('SIGTERM')
}
for (const server of servers) server.stop(true)
closeTestDb(db)
console.log('RESULT ' + JSON.stringify({ counts, events, exits, after }))
realExit(0)
`

const STOP_FIXTURE = `
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const srcDir = process.argv[2]
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
const intervals = []
const cleared = []
globalThis.setInterval = (fn, ms, ...args) => {
  const handle = realSetInterval(fn, ms, ...args)
  intervals.push(handle)
  return handle
}
globalThis.clearInterval = (handle) => {
  cleared.push(handle)
  return realClearInterval(handle)
}

const load = (file) => import(pathToFileURL(join(srcDir, file)).href)
const { startHttp } = await load('server.ts')
const { createTestDb, closeTestDb } = await load('test-context.ts')
const { TaskRepo } = await load('db/repo.ts')
const { TaskService } = await load('core/service.ts')
const { createLogger } = await load('logger.ts')

const db = createTestDb()
const svc = new TaskService(new TaskRepo(db), { leaseTtlMin: 15, scope: 'test' })
const logger = createLogger('fixture', 'off')
const events = []
const make = (tag) =>
  startHttp({ svc, port: 0, host: '127.0.0.1', logger, onShutdown: () => events.push(tag) })
const first = make('a')
const second = make('b')
first.stop(true)
const clearedAfterStop = cleared.map((handle) => intervals.indexOf(handle))
const realExit = process.exit.bind(process)
process.exit = (code) => {}
for (const listener of process.listeners('SIGINT')) listener('SIGINT')
const eventsAfterSignal = [...events]
const clearedAfterSignal = cleared.map((handle) => intervals.indexOf(handle))
second.stop(true)
closeTestDb(db)
console.log(
  'RESULT ' +
    JSON.stringify({
      intervalCount: intervals.length,
      distinctIntervals: new Set(intervals).size,
      clearedAfterStop,
      eventsAfterSignal,
      clearedAfterSignal
    })
)
realExit(0)
`

const UNREF_FIXTURE = `
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const srcDir = process.argv[2]
const load = (file) => import(pathToFileURL(join(srcDir, file)).href)
const { startHttp } = await load('server.ts')
const { createTestDb } = await load('test-context.ts')
const { TaskRepo } = await load('db/repo.ts')
const { TaskService } = await load('core/service.ts')
const { createLogger } = await load('logger.ts')

const db = createTestDb()
const svc = new TaskService(new TaskRepo(db), { leaseTtlMin: 15, scope: 'test' })
const server = startHttp({
  svc,
  port: 0,
  host: '127.0.0.1',
  logger: createLogger('fixture', 'off')
})
server.unref()
console.log('ready')
`

describe('HTTP lifecycle and stop deregistration (#2769)', () => {
  let srv: TestServer

  beforeEach(() => {
    srv = startTestServer()
  })
  afterEach(() => {
    srv.stop()
  })
  afterAll(() => {
    try {
      rmSync(LIFECYCLE_FIXTURE_DIR, { recursive: true })
    } catch {}
  })

  test('two startHttp calls leave one SIGINT/SIGTERM pair and one signal runs both hooks', () => {
    const result = fixtureResult(runFixture('signal-hooks.ts', SIGNAL_FIXTURE))
    expect(result.counts).toEqual({ sigint: 1, sigterm: 1 })
    expect(result.events).toEqual(['a', 'b'])
    expect(result.exits).toEqual([0])
    expect(result.after).toEqual({ sigint: 1, sigterm: 1 })
  })

  test('stopping one server deregisters only its shutdown and clears only its sweeper', () => {
    const result = fixtureResult(runFixture('stop-deregistration.ts', STOP_FIXTURE))
    expect(result.intervalCount).toBe(2)
    expect(result.distinctIntervals).toBe(2)
    expect(result.clearedAfterStop).toEqual([0])
    expect(result.eventsAfterSignal).toEqual(['b'])
    expect(result.clearedAfterSignal).toEqual([0, 1])
  })

  test('the sweeper alone cannot keep the process alive', () => {
    const run = runFixture('unref-sweeper.ts', UNREF_FIXTURE)
    expect(run.error).toBeUndefined()
    expect(run.status).toBe(0)
    expect(run.stdout).toContain('ready')
  })

  test('an out-of-range port in Host is 403, not 500, on /mcp and /api alike', async () => {
    const requests: Array<{ path: string; body?: string }> = [
      { path: '/mcp', body: MCP_INITIALIZE },
      { path: `/api/tasks?project=${TEST_PROJECT_SLUG}` }
    ]
    for (const request of requests) {
      const res = await rawHttp(srv.port, request.path, {
        method: request.body === undefined ? 'GET' : 'POST',
        headers: { host: 'evil.example:99999', 'content-type': 'application/json' },
        body: request.body
      })
      expect(`${request.path}: ${res.status}`).toBe(`${request.path}: 403`)
      expect(jsonBody(res)).toHaveProperty('error')
    }
  })
})

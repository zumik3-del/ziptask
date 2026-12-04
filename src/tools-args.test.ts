import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { McpServer } from '@modelcontextprotocol/server'
import { TaskRepo } from './db/repo'
import { monotonicNowMs } from './core/tasks'
import { TaskService } from './core/service'
import {
  handleCreateTask,
  handleGetTask,
  handleListTasks,
  handleClaimTask,
  handleUpdateStatus,
  handleListQueue
} from './mcp/task-tools'
import { handleAddComment, handleGetTimeline } from './mcp/comment-tools'
import { createMcpServer } from './mcp/server'
import { registerTool, READ_ONLY_ANNOTATIONS, TASK_ID, textResult } from './mcp/common'
import { createTestDb, closeTestDb, getTaskRow, json, text, textOf } from './test-context'

let db: Database
let repo: TaskRepo
let svc: TaskService
beforeEach(() => {
  db = createTestDb()
  repo = new TaskRepo(db)
  svc = new TaskService(repo, { leaseTtlMin: 15, scope: 'test' })
})
afterEach(() => {
  closeTestDb(db)
})

type Snapshot = { tasks: unknown[]; audit: unknown; comments: unknown; leases: unknown }

function snapshot(): Snapshot {
  return {
    tasks: db
      .query('SELECT id, status, version, assignee, attempts, max_attempts FROM tasks ORDER BY id')
      .all(),
    audit: db
      .query('SELECT id, task_id, agent, action, old_value, new_value FROM audit_log ORDER BY id')
      .all(),
    comments: db.query('SELECT id, task_id, agent, content, type FROM comments ORDER BY id').all(),
    leases: db.query('SELECT id, lease_expires_at FROM tasks ORDER BY id').all()
  }
}

const createTask = (title: string, priority?: string) => {
  const args: { title: string; reporter: string; priority?: any } = { title, reporter: 'dev' }
  if (priority) args.priority = priority
  return json(handleCreateTask(svc, args)).id as number
}

describe('claim_task by-id key: id is the only task-id argument (#1963, #2906)', () => {
  test('id claims exactly that task and never auto-picks', () => {
    const bait = createTask('Auto-pick bait', 'p0')
    const target = createTask('Canonical target', 'p3')

    const res = json(handleClaimTask(svc, { agent: 'dev', id: target }))
    expect(res.id).toBe(target)
    expect(getTaskRow(db, bait).status).toBe('queued')
    expect(getTaskRow(db, target).status).toBe('in_progress')
  })

  test('task_id alone is refused as an unknown argument and claims nothing', () => {
    const bait = createTask('Auto-pick bait', 'p0')
    const target = createTask('Removed alias target', 'p3')
    const before = snapshot()

    const res = handleClaimTask(svc, { agent: 'dev', task_id: target } as any)
    expect(res.isError).toBe(true)
    expect(text(res)).toBe(
      'INVALID: unknown argument task_id on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )
    expect(snapshot()).toEqual(before)
    expect(getTaskRow(db, bait).status).toBe('queued')
    expect(getTaskRow(db, target).status).toBe('queued')
  })

  test('id on a blocked-by-deps task is BLOCKED, not EMPTY', () => {
    const dep = createTask('Dep')
    const target = json(
      handleCreateTask(svc, { title: 'Target', reporter: 'dev', depends_on: [dep] })
    ).id as number
    const res = handleClaimTask(svc, { agent: 'dev', id: target })
    expect(res.isError).toBe(true)
    expect(text(res)).toContain('BLOCKED')
  })
})

describe('unknown-argument rejection on claim_task (F1 #1040)', () => {
  test('id_typo → exact INVALID text and no auto-pick; intended task still in list_queue', () => {
    const first = createTask('Intended', 'p0')
    const other = createTask('Other', 'p3')

    const res = handleClaimTask(svc, { agent: 'dev', id_typo: first } as any)
    expect(res.isError).toBe(true)
    expect(text(res)).toBe(
      'INVALID: unknown argument id_typo on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )

    const queue = text(handleListQueue(svc, {}))
    expect(queue).toContain(`${first}|p0|Intended`)
    expect(getTaskRow(db, first).status).toBe('queued')
    expect(getTaskRow(db, other).status).toBe('queued')
  })

  test('multi-key unknown input → plural "arguments" and ascending key order', () => {
    const id = createTask('Bait', 'p0')
    const res = handleClaimTask(svc, { agent: 'dev', b: 1, a: 2 } as any)
    expect(res.isError).toBe(true)
    expect(text(res)).toBe(
      'INVALID: unknown arguments a, b on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )
    expect(getTaskRow(db, id).status).toBe('queued')
  })

  test('key order on the wire does not change the message (deterministic text)', () => {
    createTask('Bait', 'p0')
    const first = text(handleClaimTask(svc, { agent: 'dev', zebra: 1, alpha: 2, mike: 3 } as any))
    const second = text(handleClaimTask(svc, { agent: 'dev', mike: 3, zebra: 1, alpha: 2 } as any))
    expect(first).toBe(
      'INVALID: unknown arguments alpha, mike, zebra on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )
    expect(second).toBe(first)
  })

  test('id_typo does not hide a valid id: guard wins, nothing claimed', () => {
    const id = createTask('Guarded', 'p0')
    const res = handleClaimTask(svc, { agent: 'dev', id: id, id_typo: 1 } as any)
    expect(res.isError).toBe(true)
    expect(text(res)).toBe(
      'INVALID: unknown argument id_typo on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )
    expect(getTaskRow(db, id).status).toBe('queued')
  })

  test('guard runs before the service: a rejected claim mutates nothing', () => {
    const id = createTask('Untouched', 'p0')
    const before = snapshot()
    handleClaimTask(svc, { agent: 'dev', id_typo: id } as any)
    expect(snapshot()).toEqual(before)
  })

  test('no reap side effect on the rejected path (reap counter untouched)', () => {
    createTask('Bait', 'p0')
    const countingRepo = new TaskRepo(db)
    let reaps = 0
    const original = countingRepo.expiredLeases.bind(countingRepo)
    countingRepo.expiredLeases = (now: string) => {
      reaps++
      return original(now)
    }
    const countingSvc = new TaskService(countingRepo, {
      leaseTtlMin: 15,
      reapCooldownSec: 0,
      scope: 'test'
    })

    expect(reaps).toBe(0)
    countingSvc.claimTask({ agent: 'dev', taskId: 1 })
    expect(reaps).toBeGreaterThan(0)

    const afterValid = reaps
    handleClaimTask(countingSvc, { agent: 'dev', id_typo: 1 } as any)
    expect(reaps).toBe(afterValid)
  })
})

describe('id 0 must not auto-pick (F1 #1040)', () => {
  test('handleClaimTask with id 0 errors and claims nothing', () => {
    const bait = createTask('Bait', 'p0')
    const res = handleClaimTask(svc, { agent: 'dev', id: 0 })
    expect(res.isError).toBe(true)
    expect(getTaskRow(db, bait).status).toBe('queued')
    expect(getTaskRow(db, bait).lease_expires_at).toBeNull()
  })

  test('service.claimTask with taskId 0 returns NOT_FOUND, never an auto-claim', () => {
    const bait = createTask('Bait', 'p0')
    const res = svc.claimTask({ agent: 'dev', taskId: 0 })
    expect(res).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: '' } })
    expect(getTaskRow(db, bait).status).toBe('queued')
  })

  test('service.claimTask with taskId -5 returns NOT_FOUND (pre-existing behaviour kept)', () => {
    const bait = createTask('Bait', 'p0')
    const res = svc.claimTask({ agent: 'dev', taskId: -5 })
    expect(res).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: '' } })
    expect(getTaskRow(db, bait).status).toBe('queued')
  })
})

describe('unknown-argument rejection on the other handlers (F1 #1040)', () => {
  function rows(): Array<{ expected: string; call: (id: number) => any }> {
    return [
      {
        expected:
          'INVALID: unknown argument bogus on create_task (accepted: assignee, depends_on, description, epic, epic_id, priority, project, reporter, title)',
        call: () =>
          handleCreateTask(svc, { title: 'Should not exist', reporter: 'dev', bogus: 1 } as any)
      },
      {
        expected:
          'INVALID: unknown argument field on get_task (accepted: fields, id, max_field_chars)',
        call: (id: number) => handleGetTask(svc, { id, field: 'x' } as any)
      },
      {
        expected:
          'INVALID: unknown argument sort on list_tasks (accepted: assignee, epic_id, fields, format, ids, is_epic, limit, max_field_chars, project, status, updated_since)',
        call: () => handleListTasks(svc, { status: 'queued', limit: 5, sort: 'id' } as any)
      },
      {
        expected:
          'INVALID: unknown argument task on update_status (accepted: agent, comment, id, renew, reset_attempts, status, version)',
        call: (id: number) =>
          handleUpdateStatus(svc, {
            id,
            agent: 'dev',
            status: 'review',
            version: 1,
            task: 'review'
          } as any)
      },
      {
        expected: 'INVALID: unknown argument agent on list_queue (accepted: limit, project)',
        call: () => handleListQueue(svc, { limit: 5, agent: 'dev' } as any)
      },
      {
        expected:
          'INVALID: unknown argument body on add_comment (accepted: agent, comment, content, id, text)',
        call: (id: number) =>
          handleAddComment(svc, { id, agent: 'dev', content: 'nope', body: 'nope' } as any)
      },
      {
        expected:
          'INVALID: unknown argument order on get_timeline (accepted: id, limit, max_text_chars, since)',
        call: (id: number) => handleGetTimeline(svc, { id, limit: 5, order: 'asc' } as any)
      }
    ]
  }

  for (const row of rows()) {
    const tool = row.expected.split(' on ')[1]!.split(' ')[0]!
    test(`${tool}: unknown key → exact INVALID text, store byte-identical`, () => {
      const id = createTask('Target', 'p0')
      const before = snapshot()
      const res = row.call(id)
      expect(res.isError).toBe(true)
      expect(text(res)).toBe(row.expected)
      expect(snapshot()).toEqual(before)
    })
  }

  test('create_task rejection does not create the task the guard blocked', () => {
    createTask('Existing', 'p0')
    const res = handleCreateTask(svc, { title: 'Ghost', reporter: 'dev', bogus: 1 } as any)
    expect(res.isError).toBe(true)
    const titles = (
      db.query('SELECT title FROM tasks ORDER BY id').all() as Array<{ title: string }>
    ).map((r) => r.title)
    expect(titles).toEqual(['Existing'])
  })

  test('update_status rejection does not transition the task', () => {
    const id = createTask('Target', 'p0')
    const res = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'review',
      version: 1,
      task: 'review'
    } as any)
    expect(res.isError).toBe(true)
    expect(getTaskRow(db, id).status).toBe('queued')
    expect(getTaskRow(db, id).version).toBe(1)
  })

  test('add_comment rejection inserts no comment row', () => {
    const id = createTask('Target', 'p0')
    const res = handleAddComment(svc, { id, agent: 'dev', content: 'nope', body: 'nope' } as any)
    expect(res.isError).toBe(true)
    const comments = db.query('SELECT COUNT(*) AS n FROM comments').get() as { n: number }
    expect(comments.n).toBe(0)
  })
})

describe('renew / reset_attempts argument contract (F2 #1065 + F3 #1066)', () => {
  function claimed(): number {
    const id = createTask('Working', 'p0')
    const res = handleClaimTask(svc, { agent: 'dev', id: id })
    expect(res.isError).toBeUndefined()
    return id
  }
  const version = (id: number) => getTaskRow(db, id).version as number

  test('renew: true is accepted on update_status and reaches the service', () => {
    const id = claimed()
    const before = getTaskRow(db, id)
    const pinned = new Date(monotonicNowMs() + 1000).toISOString()
    db.run('UPDATE tasks SET lease_expires_at = ? WHERE id = ?', [pinned, id])

    const res = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'in_progress',
      renew: true,
      version: before.version
    })
    expect(res.isError).toBeUndefined()
    expect(json(res)).toEqual({ id, status: 'in_progress', version: before.version + 1 })

    const after = getTaskRow(db, id)
    expect(after.lease_expires_at).not.toBe(pinned)
    expect(new Date(after.lease_expires_at).getTime()).toBeGreaterThan(
      monotonicNowMs() + 14 * 60_000
    )
    const renewed = db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE task_id = ? AND action = 'lease_renewed'")
      .get(id) as { n: number }
    expect(renewed.n).toBe(1)
  })

  test('renew: false is an accepted no-op argument, not an unknown key', () => {
    const id = claimed()
    const res = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'review',
      renew: false,
      version: version(id)
    })
    expect(res.isError).toBeUndefined()
    expect(json(res).status).toBe('review')
  })

  test('reset_attempts: true is accepted on update_status and echoes attempts', () => {
    const id = claimed()
    db.run('UPDATE tasks SET attempts = 2 WHERE id = ?', [id])
    const res = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'blocked',
      version: version(id),
      reset_attempts: true,
      comment: 'spent on a typo'
    })
    expect(res.isError).toBeUndefined()
    expect(json(res).attempts).toBe(0)
    expect(getTaskRow(db, id).attempts).toBe(0)
    expect(getTaskRow(db, id).max_attempts).toBe(3)
  })

  test('renew: true on claim_task → exact unknown-argument text, nothing claimed', () => {
    const id = createTask('Untouched', 'p0')
    const res = handleClaimTask(svc, { agent: 'dev', id: id, renew: true } as any)
    expect(text(res)).toBe(
      'INVALID: unknown argument renew on claim_task (accepted: agent, fields, id, lease_ttl_min, max_field_chars, project)'
    )
    expect(getTaskRow(db, id).status).toBe('queued')
    expect(getTaskRow(db, id).lease_expires_at).toBeNull()
  })

  test('reset_attempts: true on add_comment → exact unknown-argument text, no comment row', () => {
    const id = createTask('Untouched', 'p0')
    const res = handleAddComment(svc, {
      id,
      agent: 'dev',
      content: 'hi',
      reset_attempts: true
    } as any)
    expect(text(res)).toBe(
      'INVALID: unknown argument reset_attempts on add_comment (accepted: agent, comment, content, id, text)'
    )
    const comments = db.query('SELECT COUNT(*) AS n FROM comments').get() as { n: number }
    expect(comments.n).toBe(0)
  })

  test('the flags are additive: the accepted list is exactly the seven update_status keys', () => {
    const id = claimed()
    const res = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'review',
      version: version(id),
      extra_key: 1
    } as any)
    expect(text(res)).toBe(
      'INVALID: unknown argument extra_key on update_status (accepted: agent, comment, id, renew, reset_attempts, status, version)'
    )
  })
})

describe('the single unknown-argument guard (#2763)', () => {
  // The guard lives in each handler, so a direct call is guarded too and one call runs it once;
  // the registration seam only keeps the catchall pass-through. These tests read the wire payload
  // and the seam separately, so a guard re-added to the seam (run never reached, guard executed
  // before the handler) is caught even while the refusal text stays correct.
  const ADVERTISED_TOOLS = [
    'add_comment',
    'claim_task',
    'create_project',
    'create_task',
    'delete_project',
    'get_task',
    'get_template',
    'get_timeline',
    'list_projects',
    'list_queue',
    'list_tasks',
    'update_project',
    'update_status',
    'update_task'
  ]

  let server: McpServer
  let client: Client
  beforeEach(async () => {
    server = createMcpServer(svc)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'tools-args-test', version: '1.0.0' })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
  })
  afterEach(async () => {
    await client.close()
    await server.close()
  })

  // One complete, schema-valid argument set per tool: the refusal path needs a call that passes
  // input validation, and the reach-the-handler path reuses the same sets.
  function knownCalls(): Record<string, () => Record<string, unknown>> {
    return {
      add_comment: () => ({ id: createTask('Known add_comment'), agent: 'dev', content: 'hi' }),
      claim_task: () => {
        createTask('Known claim_task')
        return { project: 'test' }
      },
      create_project: () => ({ slug: 'second', folder_path: '/tmp/opencode/second' }),
      create_task: () => ({ title: 'Known create_task', reporter: 'dev', project: 'test' }),
      delete_project: () => {
        svc.projects.create({ slug: 'second', folder_path: '/tmp/opencode/second' })
        return { project: 'second' }
      },
      get_task: () => ({ id: createTask('Known get_task') }),
      get_template: () => ({ name: 'task' }),
      get_timeline: () => ({ id: createTask('Known get_timeline') }),
      list_projects: () => ({}),
      list_queue: () => ({ project: 'test' }),
      list_tasks: () => ({ project: 'test' }),
      update_project: () => ({ project: 'test', folder_path: '/tmp/opencode/renamed' }),
      update_status: () => {
        const id = createTask('Known update_status')
        handleClaimTask(svc, { agent: 'dev', task_id: id })
        return { id, agent: 'dev', status: 'review' }
      },
      update_task: () => ({ id: createTask('Known update_task'), agent: 'dev', title: 'Renamed' })
    }
  }

  test('every advertised tool refuses an unknown argument once, with its own allowlist', async () => {
    const tools = (await client.listTools()).tools
    expect(tools.map((tool) => tool.name).sort()).toEqual(ADVERTISED_TOOLS)

    const known = knownCalls()
    for (const tool of tools) {
      const properties = (tool.inputSchema as { properties?: Record<string, unknown> } | undefined)
        ?.properties
      const accepted = Object.keys(properties ?? {}).sort()
      const res: any = await client.callTool({
        name: tool.name,
        arguments: { ...known[tool.name]!(), zzz_unknown: 1 }
      })
      expect(res.isError, tool.name).toBe(true)
      expect(textOf(res), tool.name).toBe(
        `INVALID: unknown argument zzz_unknown on ${tool.name} (accepted: ${accepted.join(', ')})`
      )
    }
  })

  test('the registration seam passes the unknown argument through: the handler runs exactly once', async () => {
    const registrations: Array<{ name: string; schema: any; callback: (args: any) => any }> = []
    const fakeServer = {
      registerTool: (name: string, config: any, callback: (args: any) => any) => {
        registrations.push({ name, schema: config.inputSchema, callback })
      }
    } as unknown as McpServer

    let runs = 0
    registerTool(fakeServer, svc, {
      name: 'probe_tool',
      description: 'probe',
      annotations: READ_ONLY_ANNOTATIONS,
      shape: { id: TASK_ID },
      run: () => {
        runs += 1
        return textResult('reached the handler')
      }
    })

    const registration = registrations[0]!
    expect(registration.name).toBe('probe_tool')
    const result = await registration.callback({ id: 1, zzz_unknown: 1 })
    expect(result).toEqual(textResult('reached the handler'))
    expect(runs).toBe(1)
    expect(registration.schema.parse({ id: 1, zzz_unknown: 1 })).toEqual({
      id: 1,
      zzz_unknown: 1
    })
  })

  test('a known call on every advertised tool reaches its handler', async () => {
    const known = knownCalls()
    expect(Object.keys(known).sort()).toEqual(ADVERTISED_TOOLS)

    for (const [tool, args] of Object.entries(known)) {
      const res: any = await client.callTool({ name: tool, arguments: args() })
      expect(res.isError, `${tool}: ${textOf(res)}`).toBeUndefined()
    }
  })
})

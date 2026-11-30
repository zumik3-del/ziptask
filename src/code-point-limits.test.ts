import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { z } from 'zod/v4'
import {
  MAX_AGENT_LENGTH,
  MAX_CONTENT_LENGTH,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH
} from './core/tasks'
import { TaskRepo } from './db/repo'
import { TaskService } from './core/service'
import { handleCreateTask, handleClaimTask, handleUpdateStatus } from './mcp/task-tools'
import { handleAddComment } from './mcp/comment-tools'
import { registerAllTools } from './mcp/tools'
import { createTestDb, closeTestDb, getTaskRow, json, text } from './test-context'

const EMOJI = '\u{1F600}'
const emoji = (n: number): string => EMOJI.repeat(n)
const ascii = (n: number): string => 'a'.repeat(n)
const codePoints = (value: string): number => [...value].length

let db: Database
let repo: TaskRepo
let svc: TaskService
let shapes: Map<string, any>
beforeEach(() => {
  db = createTestDb()
  repo = new TaskRepo(db)
  svc = new TaskService(repo, { leaseTtlMin: 15, scope: 'test' })
  shapes = new Map()
  registerAllTools(
    {
      registerTool: (name: string, cfg: any) => {
        shapes.set(name, cfg.inputSchema)
      }
    } as any,
    svc
  )
})
afterEach(() => {
  closeTestDb(db)
})

const createTask = (title: string): number =>
  json(handleCreateTask(svc, { title, reporter: 'dev' })).id as number

const refused = (res: any, message: string): void => {
  expect(res.isError).toBe(true)
  expect(text(res)).toBe(message)
}

function counts(): { tasks: number; audit: number; comments: number } {
  const count = (table: string) =>
    (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
  return { tasks: count('tasks'), audit: count('audit_log'), comments: count('comments') }
}

// #2751: the whole string bound is one measurement - Unicode code points - in BOTH the advertised
// MCP schema (zod v4 `max`) and the core guard (`codePointLength`). 150 emoji are 150 code points
// but 300 UTF-16 units, so a UTF-16 counter would refuse a legal value; a vendored zod that stops
// counting code points must fail this file loudly.
type Bound = {
  tool: string
  field: string
  max: number
  message: string
  payload: Record<string, unknown>
}

const BOUNDS: Bound[] = [
  {
    tool: 'create_task',
    field: 'title',
    max: MAX_TITLE_LENGTH,
    message: 'INVALID: title too long',
    payload: { reporter: 'dev' }
  },
  {
    tool: 'create_task',
    field: 'description',
    max: MAX_DESCRIPTION_LENGTH,
    message: 'INVALID: description too long',
    payload: { title: 'desc', reporter: 'dev' }
  },
  {
    tool: 'create_task',
    field: 'reporter',
    max: MAX_AGENT_LENGTH,
    message: 'INVALID: reporter too long',
    payload: { title: 'rep' }
  },
  {
    tool: 'create_task',
    field: 'assignee',
    max: MAX_AGENT_LENGTH,
    message: 'INVALID: assignee too long',
    payload: { title: 'assign', reporter: 'dev' }
  },
  {
    tool: 'claim_task',
    field: 'agent',
    max: MAX_AGENT_LENGTH,
    message: 'INVALID: agent too long',
    payload: {}
  },
  {
    tool: 'update_status',
    field: 'agent',
    max: MAX_AGENT_LENGTH,
    message: 'INVALID: agent too long',
    payload: { id: 1, status: 'blocked', version: 1 }
  },
  {
    tool: 'update_status',
    field: 'comment',
    max: MAX_CONTENT_LENGTH,
    message: 'INVALID: comment too long',
    payload: { id: 1, agent: 'dev', status: 'blocked', version: 1 }
  },
  {
    tool: 'add_comment',
    field: 'agent',
    max: MAX_AGENT_LENGTH,
    message: 'INVALID: agent too long',
    payload: { id: 1, content: 'hi' }
  },
  {
    tool: 'add_comment',
    field: 'content',
    max: MAX_CONTENT_LENGTH,
    message: 'INVALID: content too long',
    payload: { id: 1, agent: 'dev' }
  },
  {
    tool: 'add_comment',
    field: 'text',
    max: MAX_CONTENT_LENGTH,
    message: 'INVALID: content too long',
    payload: { id: 1, agent: 'dev' }
  },
  {
    tool: 'add_comment',
    field: 'comment',
    max: MAX_CONTENT_LENGTH,
    message: 'INVALID: content too long',
    payload: { id: 1, agent: 'dev' }
  }
]

describe('the advertised MCP bounds count code points (#2751)', () => {
  for (const { tool, field, max, message, payload } of BOUNDS) {
    test(`${tool}.${field}: ${max} emoji accepted, ${max + 1} refused`, () => {
      const shape = shapes.get(tool)
      const atLimit = emoji(max)
      const overLimit = emoji(max + 1)
      expect(codePoints(atLimit)).toBe(max)
      expect(atLimit.length).toBe(max * 2)

      expect(shape.safeParse({ ...payload, [field]: atLimit }).success).toBe(true)
      const over = shape.safeParse({ ...payload, [field]: overLimit })
      expect(over.success).toBe(false)
      expect(over.error.issues[0].message).toBe(message)
    })

    test(`${tool}.${field}: the advertised maxLength is the code-point constant`, () => {
      const jsonSchema = z.toJSONSchema(shapes.get(tool)) as any
      expect(jsonSchema.properties[field].maxLength).toBe(max)
    })
  }
})

describe('the core guard counts code points too (#2751)', () => {
  test('a 150-emoji title (150 code points, 300 UTF-16 units) is accepted and stored', () => {
    const title = emoji(150)
    expect(codePoints(title)).toBe(150)
    expect(title.length).toBe(300)

    const res = handleCreateTask(svc, { title, reporter: 'dev' })
    expect(res.isError).toBeUndefined()
    const stored = getTaskRow(db, json(res).id).title as string
    expect(codePoints(stored)).toBe(150)
    expect(stored.length).toBe(300)
  })

  test('a 201-code-point title is refused with the existing message and writes nothing', () => {
    const before = counts()
    const res = handleCreateTask(svc, { title: emoji(201), reporter: 'dev' })
    refused(res, 'INVALID: title too long')
    expect(counts()).toEqual(before)
  })

  test('a 20000-emoji description is accepted and stored', () => {
    const description = emoji(MAX_DESCRIPTION_LENGTH)
    expect(description.length).toBe(MAX_DESCRIPTION_LENGTH * 2)
    const res = handleCreateTask(svc, { title: 'AtLimit', reporter: 'dev', description })
    expect(res.isError).toBeUndefined()
    expect(codePoints(getTaskRow(db, json(res).id).description)).toBe(MAX_DESCRIPTION_LENGTH)
  })

  test('a 20001-emoji description is refused with the existing message and writes nothing', () => {
    const before = counts()
    const res = handleCreateTask(svc, {
      title: 'OverLimit',
      reporter: 'dev',
      description: emoji(MAX_DESCRIPTION_LENGTH + 1)
    })
    refused(res, 'INVALID: description too long')
    expect(counts()).toEqual(before)
  })

  test('a 200-emoji reporter is accepted and stored', () => {
    const reporter = emoji(MAX_AGENT_LENGTH)
    const res = handleCreateTask(svc, { title: 'Reporter', reporter })
    expect(res.isError).toBeUndefined()
    expect(codePoints(getTaskRow(db, json(res).id).reporter)).toBe(MAX_AGENT_LENGTH)
  })

  test('a 201-emoji reporter is refused with the existing message and writes nothing', () => {
    const before = counts()
    const res = handleCreateTask(svc, {
      title: 'Reporter',
      reporter: emoji(MAX_AGENT_LENGTH + 1)
    })
    refused(res, 'INVALID: reporter too long')
    expect(counts()).toEqual(before)
  })

  test('a 200-emoji agent may claim a task', () => {
    const id = createTask('Claimed')
    const agent = emoji(MAX_AGENT_LENGTH)
    const res = handleClaimTask(svc, { agent, task_id: id })
    expect(res.isError).toBeUndefined()
    expect(getTaskRow(db, id).status).toBe('in_progress')
    expect(codePoints(getTaskRow(db, id).assignee)).toBe(MAX_AGENT_LENGTH)
  })

  test('a 201-emoji agent is refused and claims nothing', () => {
    const id = createTask('Unclaimed')
    const res = handleClaimTask(svc, { agent: emoji(MAX_AGENT_LENGTH + 1), task_id: id })
    refused(res, 'INVALID: agent too long')
    expect(getTaskRow(db, id).status).toBe('queued')
    expect(getTaskRow(db, id).assignee).toBeNull()
  })

  test('a 10000-emoji comment content is accepted and stored', () => {
    const id = createTask('Commented')
    const content = emoji(MAX_CONTENT_LENGTH)
    const res = handleAddComment(svc, { id, agent: 'dev', content })
    expect(res.isError).toBeUndefined()
    const row = db
      .query('SELECT content FROM comments WHERE id = ?')
      .get(json(res).comment_id) as any
    expect(codePoints(row.content)).toBe(MAX_CONTENT_LENGTH)
  })

  test('a 10001-emoji comment content is refused and inserts no row', () => {
    const id = createTask('Commented')
    const before = counts()
    const res = handleAddComment(svc, {
      id,
      agent: 'dev',
      content: emoji(MAX_CONTENT_LENGTH + 1)
    })
    refused(res, 'INVALID: content too long')
    expect(counts()).toEqual(before)
  })

  test('a 10000-emoji update_status comment is accepted, 10001 refused', () => {
    const id = createTask('Transition')
    const comments = () =>
      (db.query('SELECT COUNT(*) AS n FROM comments WHERE task_id = ?').get(id) as { n: number }).n

    const ok = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'blocked',
      version: 1,
      comment: emoji(MAX_CONTENT_LENGTH)
    })
    expect(ok.isError).toBeUndefined()
    expect(comments()).toBe(1)

    const before = counts()
    const over = handleUpdateStatus(svc, {
      id,
      agent: 'dev',
      status: 'queued',
      version: json(ok).version,
      comment: emoji(MAX_CONTENT_LENGTH + 1)
    })
    refused(over, 'INVALID: comment too long')
    expect(counts()).toEqual(before)
    expect(getTaskRow(db, id).status).toBe('blocked')
  })
})

describe('the ASCII boundaries keep their verdict (#2751)', () => {
  test('title 200/201 and description 20000/20001 in both the schema and the guard', () => {
    const shape = shapes.get('create_task')
    const before = counts()

    expect(shape.safeParse({ title: ascii(MAX_TITLE_LENGTH), reporter: 'dev' }).success).toBe(true)
    expect(shape.safeParse({ title: ascii(MAX_TITLE_LENGTH + 1), reporter: 'dev' }).success).toBe(
      false
    )
    expect(
      shape.safeParse({
        title: 'ascii',
        reporter: 'dev',
        description: ascii(MAX_DESCRIPTION_LENGTH)
      }).success
    ).toBe(true)
    expect(
      shape.safeParse({
        title: 'ascii',
        reporter: 'dev',
        description: ascii(MAX_DESCRIPTION_LENGTH + 1)
      }).success
    ).toBe(false)

    const atLimit = handleCreateTask(svc, { title: ascii(MAX_TITLE_LENGTH), reporter: 'dev' })
    expect(atLimit.isError).toBeUndefined()
    expect(getTaskRow(db, json(atLimit).id).title).toBe(ascii(MAX_TITLE_LENGTH))
    refused(
      handleCreateTask(svc, { title: ascii(MAX_TITLE_LENGTH + 1), reporter: 'dev' }),
      'INVALID: title too long'
    )
    expect(
      handleCreateTask(svc, {
        title: 'ascii',
        reporter: 'dev',
        description: ascii(MAX_DESCRIPTION_LENGTH)
      }).isError
    ).toBeUndefined()
    refused(
      handleCreateTask(svc, {
        title: 'ascii',
        reporter: 'dev',
        description: ascii(MAX_DESCRIPTION_LENGTH + 1)
      }),
      'INVALID: description too long'
    )
    expect(counts().tasks).toBe(before.tasks + 2)
    expect(counts().audit).toBe(before.audit + 2)
    expect(counts().comments).toBe(before.comments)
  })

  test('agent 200/201 and comment content 10000/10001 in both the schema and the guard', () => {
    const id = createTask('Ascii')
    expect(shapes.get('claim_task').safeParse({ agent: ascii(MAX_AGENT_LENGTH) }).success).toBe(
      true
    )
    expect(shapes.get('claim_task').safeParse({ agent: ascii(MAX_AGENT_LENGTH + 1) }).success).toBe(
      false
    )
    expect(
      shapes.get('add_comment').safeParse({ id, agent: 'dev', content: ascii(MAX_CONTENT_LENGTH) })
        .success
    ).toBe(true)
    expect(
      shapes
        .get('add_comment')
        .safeParse({ id, agent: 'dev', content: ascii(MAX_CONTENT_LENGTH + 1) }).success
    ).toBe(false)

    expect(
      handleClaimTask(svc, { agent: ascii(MAX_AGENT_LENGTH), task_id: id }).isError
    ).toBeUndefined()
    expect(getTaskRow(db, id).assignee).toBe(ascii(MAX_AGENT_LENGTH))

    const before = counts()
    refused(
      handleAddComment(svc, { id, agent: 'dev', content: ascii(MAX_CONTENT_LENGTH + 1) }),
      'INVALID: content too long'
    )
    expect(counts()).toEqual(before)
    expect(
      handleAddComment(svc, { id, agent: 'dev', content: ascii(MAX_CONTENT_LENGTH) }).isError
    ).toBeUndefined()
    expect(counts().comments).toBe(before.comments + 1)
  })
})

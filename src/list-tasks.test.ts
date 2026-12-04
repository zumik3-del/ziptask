import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import type { Database } from 'bun:sqlite'
import type { TaskStatus } from './core/tasks'
import { TaskRepo } from './db/repo'
import { TaskService } from './core/service'
import type { ListTasksFilters } from './core/types'
import { handleListTasks } from './mcp/task-tools'
import { createTestDb, closeTestDb, json, testProjectId } from './test-context'

let db: Database
let repo: TaskRepo
beforeEach(() => {
  db = createTestDb()
  repo = new TaskRepo(db)
})
afterEach(() => {
  closeTestDb(db)
})

const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

type Seeded = {
  title: string
  createdAt?: string
  updatedAt?: string
  status?: TaskStatus
  assignee?: string
  epicId?: number
  isEpic?: boolean
}

const seed = (t: Seeded): number => {
  const { id } = repo.insertTask({
    title: t.title,
    description: null,
    status: t.isEpic === true ? 'open' : 'queued',
    priority: 'p2',
    reporter: 'dev',
    depends_on: '[]',
    now: t.createdAt ?? at(0),
    maxAttempts: 3,
    epicId: t.epicId,
    isEpic: t.isEpic,
    projectId: testProjectId(repo)
  })
  if (t.status !== undefined) db.run('UPDATE tasks SET status = ? WHERE id = ?', [t.status, id])
  if (t.assignee !== undefined)
    db.run('UPDATE tasks SET assignee = ? WHERE id = ?', [t.assignee, id])
  if (t.updatedAt !== undefined) {
    db.run('UPDATE tasks SET updated_at = ? WHERE id = ?', [t.updatedAt, id])
  }
  return id
}

const svc = () => new TaskService(repo, { leaseTtlMin: 15, scope: 'test' })

describe('listTasks total semantics', () => {
  test('no filter: total equals the match count', () => {
    seed({ title: 'a' })
    seed({ title: 'b' })
    seed({ title: 'c' })
    const { rows, total } = repo.listTasks({ limit: 50 })
    expect(total).toBe(3)
    expect(rows.length).toBe(3)
  })

  test('status filter: total counts only the matching status', () => {
    seed({ title: 'queued-1' })
    seed({ title: 'queued-2' })
    seed({ title: 'in-progress', status: 'in_progress' })
    const { rows, total } = repo.listTasks({ status: 'in_progress', limit: 50 })
    expect(total).toBe(1)
    expect(rows.map((r) => r.title)).toEqual(['in-progress'])
  })

  test('assignee filter: total counts only the matching assignee', () => {
    seed({ title: 'agent-1-a', assignee: 'agent-1' })
    seed({ title: 'agent-1-b', assignee: 'agent-1' })
    seed({ title: 'agent-2', assignee: 'agent-2' })
    seed({ title: 'unassigned' })
    const { rows, total } = repo.listTasks({ assignee: 'agent-1', limit: 50 })
    expect(total).toBe(2)
    expect(rows.map((r) => r.title).sort()).toEqual(['agent-1-a', 'agent-1-b'])
  })

  test('updated_since filter: total counts only rows updated at or after the cursor', () => {
    seed({ title: 'old', updatedAt: at(10) })
    seed({ title: 'newer', updatedAt: at(20) })
    seed({ title: 'newest', updatedAt: at(30) })
    const { rows, total } = repo.listTasks({ updatedSinceIso: at(15), limit: 50 })
    expect(total).toBe(2)
    expect(rows.map((r) => r.title).sort()).toEqual(['newer', 'newest'])
  })

  test('epic_id filter: total counts only the epic children', () => {
    const epicId = seed({ title: 'epic', isEpic: true })
    seed({ title: 'child-1', epicId })
    seed({ title: 'child-2', epicId })
    seed({ title: 'unrelated' })
    const { rows, total } = repo.listTasks({ epicId, limit: 50 })
    expect(total).toBe(2)
    expect(rows.map((r) => r.title).sort()).toEqual(['child-1', 'child-2'])
  })

  test('is_epic filter: total counts epics and non-epics separately', () => {
    seed({ title: 'epic', isEpic: true })
    seed({ title: 'regular-1' })
    seed({ title: 'regular-2' })
    seed({ title: 'regular-3' })
    expect(repo.listTasks({ isEpic: true, limit: 50 }).total).toBe(1)
    expect(repo.listTasks({ isEpic: false, limit: 50 }).total).toBe(3)
  })

  test('total is unaffected by limit, including limit 0', () => {
    for (let i = 0; i < 4; i++) seed({ title: `task-${i}`, createdAt: at(i) })
    const one = repo.listTasks({ limit: 1 })
    const three = repo.listTasks({ limit: 3 })
    const none = repo.listTasks({ limit: 0 })
    expect(one).toMatchObject({ total: 4 })
    expect(one.rows.length).toBe(1)
    expect(three).toMatchObject({ total: 4 })
    expect(three.rows.length).toBe(3)
    expect(none).toMatchObject({ total: 4 })
    expect(none.rows.length).toBe(0)
  })

  test('the limit-independent total surfaces through the list_tasks tool', () => {
    for (let i = 0; i < 3; i++) seed({ title: `tool-${i}`, createdAt: at(i) })
    const res = json(handleListTasks(svc(), { limit: 1 }))
    expect(res.total).toBe(3)
    expect(res.tasks.length).toBe(1)
  })
})

describe('listTasks page contents and ordering', () => {
  test('known fixture: created_at DESC, id DESC tie-break, and limit only trims the page', () => {
    const oldest = seed({ title: 'oldest', createdAt: at(1) })
    const tieA = seed({ title: 'tie-a', createdAt: at(2) })
    const tieB = seed({ title: 'tie-b', createdAt: at(2) })
    const newest = seed({ title: 'newest', createdAt: at(3) })
    const { rows, total } = repo.listTasks({ limit: 3 })
    expect(rows.map((r) => r.id)).toEqual([newest, tieB, tieA])
    expect(rows.map((r) => r.title)).toEqual(['newest', 'tie-b', 'tie-a'])
    expect(total).toBe(4)
    expect(rows.map((r) => r.id)).not.toContain(oldest)
  })

  test('filtered page preserves created_at DESC ordering', () => {
    const a = seed({ title: 'a', createdAt: at(1), status: 'in_progress' })
    const b = seed({ title: 'b', createdAt: at(2) })
    const c = seed({ title: 'c', createdAt: at(3), status: 'in_progress' })
    const filtered = repo.listTasks({ status: 'in_progress', limit: 50 })
    expect(filtered.rows.map((r) => r.id)).toEqual([c, a])
    expect(filtered.rows.map((r) => r.id)).not.toContain(b)
  })
})

const DEFAULT_PAGE_SQL = /ORDER BY t\.created_at DESC, t\.id DESC/
const COUNT_SQL = /SELECT COUNT\(\*\) AS cnt FROM tasks t/

function explain(sql: string, ...binds: (string | number)[]): string {
  return (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...binds) as { detail: string }[])
    .map((row) => row.detail)
    .join('\n')
}

function captureListTasksSql(filters: ListTasksFilters): { page: string; count: string } {
  const captured: string[] = []
  const traced = new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop)
      if (typeof value !== 'function') return value
      if (prop === 'query') {
        return (sql: string) => {
          captured.push(sql)
          return (db.query as (q: string) => unknown)(sql)
        }
      }
      return value.bind(target)
    }
  }) as Database
  new TaskRepo(traced).listTasks(filters)
  const page = captured.find((sql) => DEFAULT_PAGE_SQL.test(sql))
  const count = captured.find((sql) => COUNT_SQL.test(sql))
  if (page === undefined || count === undefined) {
    throw new Error(`listTasks statements not captured: ${captured.join('\n')}`)
  }
  return { page, count }
}

describe('listTasks query plan', () => {
  test('default project listing uses idx_tasks_project_created_at_id without a temp B-tree sort', () => {
    for (let i = 0; i < 6; i++) seed({ title: `plan-${i}`, createdAt: at(i) })
    const projectId = testProjectId(repo)
    const { page } = captureListTasksSql({ projectId, limit: 3 })
    const plan = explain(page, projectId, 3)
    expect(plan).toContain('idx_tasks_project_created_at_id')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  test('the separate COUNT is covered by the same index', () => {
    for (let i = 0; i < 6; i++) seed({ title: `count-${i}`, createdAt: at(i) })
    const projectId = testProjectId(repo)
    const { count } = captureListTasksSql({ projectId, limit: 3 })
    const plan = explain(count, projectId)
    expect(plan).toContain('COVERING INDEX idx_tasks_project_created_at_id')
    expect(plan).not.toContain('TEMP B-TREE')
  })
})

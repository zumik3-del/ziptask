import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { ok } from './core/result'
import { TaskRepo } from './db/repo'
import { TaskService } from './core/service'
import { handleClaimTask, handleListQueue } from './mcp/task-tools'
import { createTestDb, closeTestDb, json, text, testProjectId } from './test-context'
import { CANDIDATES_PAGE_SIZE } from './defaults'
import { readyCandidates } from './core/candidates'
import type { CandidateStore } from './core/types'
import type { Task } from './core/tasks'

let db: Database
let repo: TaskRepo
let svc: TaskService
let projectId: number

beforeEach(() => {
  db = createTestDb()
  repo = new TaskRepo(db)
  svc = new TaskService(repo, { leaseTtlMin: 15, scope: 'test' })
  projectId = testProjectId(repo)
})
afterEach(() => {
  closeTestDb(db)
})

const CREATED_AT = '2026-01-01T00:00:00.000Z'
const CREATED_AT_LATER = '2026-01-01T00:00:01.000Z'

function seedQueued(
  title: string,
  opts: { dependsOn?: number[]; createdAt?: string } = {}
): number {
  return repo.insertTask({
    title,
    description: null,
    status: 'queued',
    priority: 'p2',
    reporter: 'dev',
    depends_on: JSON.stringify(opts.dependsOn ?? []),
    now: opts.createdAt ?? CREATED_AT,
    maxAttempts: 3,
    projectId
  }).id
}

function queueIds(): number[] {
  return text(handleListQueue(svc, {}))
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => Number(line.split('|')[0]))
}

describe('candidate pagination past the clamped offset (#1847)', () => {
  test('list_queue reaches a ready row behind 1100 queued rows', () => {
    const blocker = seedQueued('blocker', { createdAt: CREATED_AT_LATER })
    repo.transaction(() => {
      for (let i = 0; i < 1100; i++) seedQueued(`dependent ${i}`, { dependsOn: [blocker] })
      return ok(undefined)
    })

    expect(queueIds()).toEqual([blocker])
  })

  test('claim_task auto-pick claims a ready row behind 1100 queued rows', () => {
    const blocker = seedQueued('blocker', { createdAt: CREATED_AT_LATER })
    repo.transaction(() => {
      for (let i = 0; i < 1100; i++) seedQueued(`dependent ${i}`, { dependsOn: [blocker] })
      return ok(undefined)
    })

    const claim = handleClaimTask(svc, { agent: 'agent-1' })
    expect(claim.isError).toBeFalsy()
    expect(json(claim).id).toBe(blocker)
  })

  test('list_queue lists a ready row inside the 1000-1099 window exactly once', () => {
    const ready = seedQueued('ready', { createdAt: CREATED_AT_LATER })
    const blocker = seedQueued('blocker', { dependsOn: [ready] })
    repo.transaction(() => {
      for (let i = 0; i < 1000; i++) seedQueued(`dependent ${i}`, { dependsOn: [blocker] })
      return ok(undefined)
    })

    const ids = queueIds()
    expect([...new Set(ids)]).toEqual([ready])
    expect(ids).toEqual([ready])
  })

  test('queuedCandidates reads past the 1000-row result ceiling', () => {
    const ids: number[] = []
    repo.transaction(() => {
      for (let i = 0; i < 1101; i++) ids.push(seedQueued(`task ${i}`))
      return ok(undefined)
    })

    const tail = repo.queuedCandidates(100, projectId, 1100)
    expect(tail.map((task) => task.id)).toEqual([ids[1100]])
  })
})

function hydratedTask(id: number, title: string): Task {
  return {
    id,
    title,
    description: null,
    status: 'queued',
    priority: 'p2',
    assignee: null,
    reporter: 'dev',
    depends_on: '[]',
    attempts: 0,
    max_attempts: 3,
    lease_expires_at: null,
    version: 1,
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
    completed_at: null,
    epic_id: null,
    is_epic: false,
    project: 'test'
  }
}

function candidateStore(
  scanned: Array<Pick<Task, 'id' | 'depends_on'>>,
  hydrated: Array<[number, Task | null]>
): CandidateStore {
  return {
    queuedCandidates: () => scanned,
    statusesOf: () => new Map(),
    batchTasks: () => new Map(hydrated)
  }
}

describe('thin candidate scan and hydration (#2760)', () => {
  test('queuedCandidates carries exactly id and depends_on, never a task body or the project slug', () => {
    const id = seedQueued('thin', { dependsOn: [7] })
    const [row] = repo.queuedCandidates(100, projectId)

    expect(row.id).toBe(id)
    expect(JSON.parse(row.depends_on)).toEqual([7])
    expect(Object.keys(row).sort()).toEqual(['depends_on', 'id'])
  })

  test('readyCandidates hydrates the scanned ids into full tasks', () => {
    const id = seedQueued('hydrated')

    const ready = readyCandidates(repo, 10, 10_000, projectId)

    expect(ready.map((task) => task.id)).toEqual([id])
    expect(ready[0].title).toBe('hydrated')
    expect(ready[0].status).toBe('queued')
    expect(ready[0].project).toBe('test')
  })

  test('a hydration miss is skipped, never yielded as a partial row', () => {
    const store = candidateStore(
      [
        { id: 1, depends_on: '[]' },
        { id: 2, depends_on: '[]' }
      ],
      [
        [1, hydratedTask(1, 'first')],
        [2, null]
      ]
    )

    expect(readyCandidates(store, 10, 10_000, 1)).toEqual([hydratedTask(1, 'first')])
  })

  test('hydration follows the scan order, not the batch map order', () => {
    const store = candidateStore(
      [
        { id: 3, depends_on: '[]' },
        { id: 1, depends_on: '[]' },
        { id: 2, depends_on: '[]' }
      ],
      [
        [2, hydratedTask(2, 'second')],
        [1, hydratedTask(1, 'first')],
        [3, hydratedTask(3, 'third')]
      ]
    )

    expect(readyCandidates(store, 10, 10_000, 1).map((task) => task.id)).toEqual([3, 1, 2])
  })
})

type CandidateCalls = {
  offsets: number[]
  statusIds: number[][]
  hydratedIds: number[][]
}

function numberedIds(count: number, first = 1): number[] {
  return Array.from({ length: count }, (_, index) => first + index)
}

function recordingStore(
  pages: number[][],
  hydrate: (id: number) => Task | null
): { store: CandidateStore; calls: CandidateCalls } {
  const calls: CandidateCalls = { offsets: [], statusIds: [], hydratedIds: [] }
  const store: CandidateStore = {
    queuedCandidates: (_limit, _projectId, offset) => {
      const from = offset ?? 0
      calls.offsets.push(from)
      return (pages[from / CANDIDATES_PAGE_SIZE] ?? []).map((id) => ({ id, depends_on: '[]' }))
    },
    statusesOf: (ids) => {
      calls.statusIds.push([...ids])
      return new Map()
    },
    batchTasks: (ids) => {
      calls.hydratedIds.push([...ids])
      return new Map(ids.map((id) => [id, hydrate(id)]))
    }
  }
  return { store, calls }
}

// #2775: the page budget is spent only by rows that survive hydration, so a concurrently deleted
// id must be skipped without shortening the page, without a second hydration call and without
// re-scanning the page it came from.
describe('a hydration miss keeps the page filling (#2775)', () => {
  test('a scanned id missing from hydration does not spend the budget', () => {
    const { store, calls } = recordingStore([numberedIds(3)], (id) =>
      id === 1 ? null : hydratedTask(id, `task ${id}`)
    )

    expect(readyCandidates(store, 2, 10_000, 1)).toEqual([
      hydratedTask(2, 'task 2'),
      hydratedTask(3, 'task 3')
    ])
    expect(calls.hydratedIds).toEqual([[1, 2, 3]])
  })

  test('the scan keeps filling from the next page when the first yields one live row', () => {
    const firstPage = numberedIds(CANDIDATES_PAGE_SIZE)
    const { store, calls } = recordingStore([firstPage, [101, 102]], (id) =>
      id === 100 || id === 101 ? hydratedTask(id, `task ${id}`) : null
    )

    expect(readyCandidates(store, 2, 10_000, 1).map((task) => task.id)).toEqual([100, 101])
    expect(calls.offsets).toEqual([0, CANDIDATES_PAGE_SIZE])
    expect(calls.hydratedIds).toEqual([firstPage, [101, 102]])
  })

  test('hydration is one batchTasks call per page over the scanned ids in scan order', () => {
    const { store, calls } = recordingStore([[3, 1, 2]], (id) => hydratedTask(id, `task ${id}`))

    expect(readyCandidates(store, 2, 10_000, 1).map((task) => task.id)).toEqual([3, 1])
    expect(calls.hydratedIds).toEqual([[3, 1, 2]])
    expect(calls.statusIds.flat()).toEqual([])
  })

  test('an all-missing page terminates with an empty result', () => {
    const { store, calls } = recordingStore([numberedIds(CANDIDATES_PAGE_SIZE)], () => null)

    expect(readyCandidates(store, 2, 10_000, 1)).toEqual([])
    expect(calls.offsets).toEqual([0, CANDIDATES_PAGE_SIZE])
  })

  test('a dependency-free page issues no status query', () => {
    const id = seedQueued('no deps')
    const original = db.query.bind(db)
    const spy = spyOn(db, 'query').mockImplementation((statement: string) => original(statement))
    try {
      expect(readyCandidates(repo, 10, 10_000, projectId).map((task) => task.id)).toEqual([id])
    } finally {
      spy.mockRestore()
    }

    const statements = spy.mock.calls.map(([statement]) => statement)
    expect(statements.some((statement) => statement.includes('SELECT id, status FROM tasks'))).toBe(
      false
    )
  })
})

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { openDatabase } from './db/db'
import { MIGRATIONS } from './db/migrations'
import { createTestDb, closeTestDb, makeTempDbPath, removeTempDb } from './test-context'

let db: Database
beforeEach(() => {
  db = createTestDb()
})
afterEach(() => {
  closeTestDb(db)
})

describe('schema migration (v2)', () => {
  test('fresh db has correct tables', () => {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {
      name: string
    }[]
    const names = tables.map((t) => t.name)
    expect(names).toContain('tasks')
    expect(names).toContain('comments')
    expect(names).toContain('audit_log')
    expect(names).toContain('schema_version')
  })

  test('tasks table has no removed columns, no parent_id index (v2)', () => {
    const cols = db.query('PRAGMA table_info(tasks)').all() as any[]
    const names = cols.map((c) => c.name)
    expect(names).not.toContain('task_path')
    expect(names).not.toContain('result_path')
    expect(names).not.toContain('parent_id')
    const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as {
      name: string
    }[]
    expect(indexes.map((i) => i.name)).not.toContain('idx_tasks_parent_id')
  })

  test('comments table has type column default comment (v2)', () => {
    const cols = db.query('PRAGMA table_info(comments)').all() as any[]
    const typeCol = cols.find((c) => c.name === 'type')
    expect(typeCol).toBeDefined()
    expect(typeCol.notnull).toBe(1)
    expect(typeCol.dflt_value).toBe("'comment'")
  })
})

describe('schema cascade (v4)', () => {
  test('comments and audit_log reference tasks with ON DELETE CASCADE', () => {
    for (const table of ['comments', 'audit_log']) {
      const fks = db.query(`PRAGMA foreign_key_list(${table})`).all() as any[]
      expect(fks).toHaveLength(1)
      expect(fks[0].table).toBe('tasks')
      expect(fks[0].on_delete).toBe('CASCADE')
    }
  })

  test('the task_id indexes survive the v4 table rebuild', () => {
    const names = (
      db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]
    ).map((i) => i.name)
    expect(names).toContain('idx_comments_task_id')
    expect(names).toContain('idx_audit_log_task_id')
  })
})

describe('schema guard (v1.6)', () => {
  function openAndClose(path: string) {
    const db = openDatabase(path)
    db.close()
  }

  test('fresh empty DB opens and stamps MIGRATIONS.length', () => {
    const path = makeTempDbPath('schema-guard')
    try {
      const db = openDatabase(path)
      const row = db.query('SELECT version FROM schema_version LIMIT 1').get() as {
        version: number
      } | null
      expect(row?.version).toBe(MIGRATIONS.length)
      db.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('V < L upgrades: applies missing migrations and stamps L', () => {
    const path = makeTempDbPath('schema-guard')
    try {
      const db = openDatabase(path)
      db.close()
      const db2 = openDatabase(path)
      const downgrade = db2.transaction(() => {
        db2.run('DROP INDEX IF EXISTS idx_tasks_epic_id')
        db2.run('ALTER TABLE tasks DROP COLUMN epic_id')
        db2.run('DROP INDEX IF EXISTS idx_tasks_queued_candidates')
        db2.run('ALTER TABLE tasks DROP COLUMN is_epic')
        db2.run('DROP INDEX IF EXISTS idx_tasks_project_status_priority')
        db2.run('DROP INDEX IF EXISTS idx_tasks_queued_candidates')
        db2.run('DROP INDEX IF EXISTS idx_tasks_lease_expires_at')
        db2.run('DROP INDEX IF EXISTS idx_tasks_created_at_id')
        db2.run('DROP INDEX IF EXISTS idx_tasks_project_created_at_id')
        db2.run('ALTER TABLE tasks DROP COLUMN project_id')
        db2.run('DELETE FROM schema_version')
        db2.run('INSERT INTO schema_version (version) VALUES (?)', [2])
      })
      downgrade()
      db2.close()
      const db3 = openDatabase(path)
      const row = db3.query('SELECT version FROM schema_version LIMIT 1').get() as {
        version: number
      } | null
      expect(row?.version).toBe(MIGRATIONS.length)
      const cols = db3.query('PRAGMA table_info(tasks)').all() as any[]
      expect(cols.map((c) => c.name)).toContain('is_epic')
      const idx = (
        db3.query("SELECT name FROM sqlite_master WHERE type='index'").all() as any[]
      ).map((r) => r.name)
      expect(idx).toContain('idx_audit_log_task_id')
      expect(idx).toContain('idx_comments_task_id')
      expect(idx).toContain('idx_tasks_status_completed')
      db3.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('V > L throws exact R4 message, DB unchanged', () => {
    const path = makeTempDbPath('schema-guard')
    try {
      openAndClose(path)
      const db = openDatabase(path)
      db.run('DELETE FROM schema_version')
      db.run('INSERT INTO schema_version (version) VALUES (?)', [99])
      db.close()
      let thrown: Error | null = null
      try {
        openDatabase(path)
      } catch (err) {
        thrown = err as Error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(thrown!.message).toBe(
        `SCHEMA: database schema version 99 is newer than this binary supports (${MIGRATIONS.length}); upgrade ziptask or restore the database from backup`
      )
      const raw = new Database(path)
      const ver = raw.query('SELECT version FROM schema_version LIMIT 1').get() as {
        version: number
      } | null
      expect(ver?.version).toBe(99)
      const int = raw.query('SELECT * FROM sqlite_master').all() as { type: string; name: string }[]
      expect(int.some((r) => r.type === 'table' && r.name === 'tasks')).toBe(true)
      raw.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('divergent DB stamps a lower version on full schema fires R5', () => {
    const path = makeTempDbPath('schema-guard')
    try {
      openAndClose(path)
      const db = openDatabase(path)
      db.run('DELETE FROM schema_version')
      db.run('INSERT INTO schema_version (version) VALUES (?)', [2])
      db.close()
      let thrown: Error | null = null
      try {
        openDatabase(path)
      } catch (err) {
        thrown = err as Error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(thrown!.message).toMatch(
        /^SCHEMA: migration to version \d+ failed at step \d+ \(from \d+\)/
      )
      expect(thrown!.message).toMatch(/original: /)
      const raw = new Database(path)
      const ver = raw.query('SELECT version FROM schema_version LIMIT 1').get() as {
        version: number
      } | null
      expect(ver?.version).toBe(2)
      raw.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('v3 -> v4 rebuild preserves child rows and adds ON DELETE CASCADE', () => {
    const V3_STATEMENT_COUNT = 12
    const path = makeTempDbPath('schema-guard')
    try {
      const raw = new Database(path)
      raw.exec('PRAGMA foreign_keys = ON')
      let id = 0
      const build = raw.transaction(() => {
        for (let i = 0; i < V3_STATEMENT_COUNT; i++) raw.exec(MIGRATIONS[i])
        raw.run('DELETE FROM schema_version')
        raw.run('INSERT INTO schema_version (version) VALUES (?)', [V3_STATEMENT_COUNT])
        id = Number(
          raw.run(
            "INSERT INTO tasks (title, reporter, status, created_at, updated_at) VALUES ('t', 'dev', 'queued', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')"
          ).lastInsertRowid
        )
        raw.run(
          "INSERT INTO comments (task_id, agent, content, created_at) VALUES (?, 'dev', 'hi', '2026-01-01T00:00:00.000Z')",
          [id]
        )
        raw.run(
          "INSERT INTO audit_log (task_id, agent, action, created_at) VALUES (?, 'dev', 'create', '2026-01-01T00:00:00.000Z')",
          [id]
        )
      })
      build()
      raw.close()

      const db = openDatabase(path)
      expect(
        (db.query('SELECT version FROM schema_version LIMIT 1').get() as { version: number })
          .version
      ).toBe(MIGRATIONS.length)
      expect(
        (db.query('SELECT COUNT(*) AS n FROM comments WHERE task_id = ?').get(id) as { n: number })
          .n
      ).toBe(1)
      expect(
        (db.query('SELECT COUNT(*) AS n FROM audit_log WHERE task_id = ?').get(id) as { n: number })
          .n
      ).toBe(1)
      expect((db.query('PRAGMA foreign_key_list(comments)').all() as any[])[0].on_delete).toBe(
        'CASCADE'
      )

      db.run('DELETE FROM tasks WHERE id = ?', [id])
      expect(
        (db.query('SELECT COUNT(*) AS n FROM comments WHERE task_id = ?').get(id) as { n: number })
          .n
      ).toBe(0)
      db.close()
    } finally {
      removeTempDb(path)
    }
  })
})

describe('schema 33 -> 36 (dead-index drop)', () => {
  const V33_STATEMENT_COUNT = 33
  const SEED_TIME = '2026-01-01T00:00:00.000Z'
  const FUTURE_LEASE = '2099-01-01T00:00:00.000Z'
  const DEAD_INDEXES = [
    'idx_tasks_assignee_status',
    'idx_tasks_created_at_id',
    'idx_tasks_status_priority'
  ]
  const LIVE_INDEXES = [
    'idx_tasks_project_created_at_id',
    'idx_tasks_project_status_priority',
    'idx_tasks_status_completed'
  ]

  const indexNames = (db: Database): string[] =>
    (db.query("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[])
      .map((r) => r.name)
      .sort()

  const buildV33Db = (path: string): void => {
    const raw = new Database(path)
    raw.exec('PRAGMA foreign_keys = ON')
    const build = raw.transaction(() => {
      for (let i = 0; i < V33_STATEMENT_COUNT; i++) raw.exec(MIGRATIONS[i])
      raw.run('DELETE FROM schema_version')
      raw.run('INSERT INTO schema_version (version) VALUES (?)', [V33_STATEMENT_COUNT])
      raw.run(
        'INSERT INTO projects (slug, folder_path, created_at, updated_at) VALUES (?, ?, ?, ?)',
        ['p', '/tmp/p', SEED_TIME, SEED_TIME]
      )
      const projectId = (
        raw.query('SELECT id FROM projects WHERE slug = ?').get('p') as { id: number }
      ).id
      const seedTask = (
        title: string,
        status: string,
        fields: {
          assignee?: string
          lease?: string
          completedAt?: string
          isEpic?: number
          epicId?: number
          attempts?: number
          projectId?: number | null
        } = {}
      ) =>
        raw.run(
          `INSERT INTO tasks (title, reporter, status, priority, assignee, attempts, depends_on, is_epic, epic_id, project_id, lease_expires_at, completed_at, version, created_at, updated_at)
           VALUES (?, 'dev', ?, 'p2', ?, ?, '[]', ?, ?, ?, ?, ?, 1, ?, ?)`,
          [
            title,
            status,
            fields.assignee ?? null,
            fields.attempts ?? 0,
            fields.isEpic ?? 0,
            fields.epicId ?? null,
            fields.projectId === undefined ? projectId : fields.projectId,
            fields.lease ?? null,
            fields.completedAt ?? null,
            SEED_TIME,
            SEED_TIME
          ]
        )
      const epicId = Number(seedTask('epic', 'open', { isEpic: 1 }).lastInsertRowid)
      seedTask('queued', 'queued')
      seedTask('in-progress', 'in_progress', { assignee: 'developer', lease: FUTURE_LEASE })
      seedTask('review', 'review')
      seedTask('blocked', 'blocked')
      seedTask('done', 'done', { completedAt: SEED_TIME })
      seedTask('failed', 'failed', { attempts: 3 })
      seedTask('canceled', 'canceled', { completedAt: SEED_TIME })
      seedTask('subtask', 'queued', { epicId })
      seedTask('no-project', 'queued', { projectId: null })
      raw.run('INSERT INTO comments (task_id, agent, content, created_at) VALUES (?, ?, ?, ?)', [
        epicId,
        'dev',
        'note',
        SEED_TIME
      ])
      raw.run('INSERT INTO audit_log (task_id, agent, action, created_at) VALUES (?, ?, ?, ?)', [
        epicId,
        'dev',
        'create',
        SEED_TIME
      ])
    })
    build()
    raw.close()
  }

  const snapshot = (db: Database) => ({
    tasks: db.query('SELECT * FROM tasks ORDER BY id').all(),
    comments: db.query('SELECT * FROM comments ORDER BY id').all(),
    audit: db.query('SELECT * FROM audit_log ORDER BY id').all(),
    projects: db.query('SELECT * FROM projects ORDER BY id').all()
  })

  const versionOf = (db: Database): number =>
    (db.query('SELECT version FROM schema_version LIMIT 1').get() as { version: number }).version

  test('v33 -> current drops exactly the three dead indexes and keeps the live ones', () => {
    const path = makeTempDbPath('schema-v33-indexes')
    try {
      buildV33Db(path)
      const before = new Database(path)
      const beforeIndexes = indexNames(before)
      for (const name of DEAD_INDEXES) expect(beforeIndexes).toContain(name)
      for (const name of LIVE_INDEXES) expect(beforeIndexes).toContain(name)
      before.close()

      const upgraded = openDatabase(path)
      const afterIndexes = indexNames(upgraded)
      const reachedVersion = versionOf(upgraded)
      upgraded.close()

      expect(beforeIndexes.filter((name) => !afterIndexes.includes(name))).toEqual(DEAD_INDEXES)
      expect(afterIndexes.filter((name) => !beforeIndexes.includes(name))).toEqual([])
      for (const name of DEAD_INDEXES) expect(afterIndexes).not.toContain(name)
      for (const name of LIVE_INDEXES) expect(afterIndexes).toContain(name)
      expect(reachedVersion).toBe(36)
    } finally {
      removeTempDb(path)
    }
  })

  test('the upgrade preserves every task, comment, audit and project row', () => {
    const path = makeTempDbPath('schema-v33-rows')
    try {
      buildV33Db(path)
      const before = new Database(path)
      const beforeState = snapshot(before)
      expect((beforeState.tasks as any[]).length).toBe(10)
      before.close()

      const upgraded = openDatabase(path)
      expect(versionOf(upgraded)).toBe(36)
      const afterState = snapshot(upgraded)
      upgraded.close()

      expect(afterState).toEqual(beforeState)
      expect((afterState.tasks as any[]).map((t) => t.status)).toEqual([
        'open',
        'queued',
        'in_progress',
        'review',
        'blocked',
        'done',
        'failed',
        'canceled',
        'queued',
        'queued'
      ])
    } finally {
      removeTempDb(path)
    }
  })

  test('a v33 DB already missing a dead index upgrades without error (DROP IF EXISTS)', () => {
    const path = makeTempDbPath('schema-v33-partial')
    try {
      buildV33Db(path)
      const raw = new Database(path)
      raw.run('DROP INDEX idx_tasks_assignee_status')
      raw.close()

      const upgraded = openDatabase(path)
      expect(versionOf(upgraded)).toBe(36)
      const afterIndexes = indexNames(upgraded)
      upgraded.close()

      for (const name of DEAD_INDEXES) expect(afterIndexes).not.toContain(name)
      for (const name of LIVE_INDEXES) expect(afterIndexes).toContain(name)
    } finally {
      removeTempDb(path)
    }
  })

  test('a fresh DB reaches the same final index set as an upgraded one', () => {
    const upgradedPath = makeTempDbPath('schema-v33-compare')
    const freshPath = makeTempDbPath('schema-fresh-indexes')
    try {
      buildV33Db(upgradedPath)
      const upgraded = openDatabase(upgradedPath)
      const upgradedIndexes = indexNames(upgraded)
      upgraded.close()

      const fresh = openDatabase(freshPath)
      expect(versionOf(fresh)).toBe(36)
      const freshIndexes = indexNames(fresh)
      fresh.close()

      expect(upgradedIndexes).toEqual(freshIndexes)
      for (const name of DEAD_INDEXES) expect(freshIndexes).not.toContain(name)
    } finally {
      removeTempDb(upgradedPath)
      removeTempDb(freshPath)
    }
  })

  test('the dead-index drops are the final three appended statements (append-only pin)', () => {
    expect(MIGRATIONS.length).toBe(36)
    expect(MIGRATIONS.slice(-3)).toEqual([
      'DROP INDEX IF EXISTS idx_tasks_status_priority',
      'DROP INDEX IF EXISTS idx_tasks_assignee_status',
      'DROP INDEX IF EXISTS idx_tasks_created_at_id'
    ])
  })
})

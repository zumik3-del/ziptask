import { describe, test, expect } from 'bun:test'
import { readdirSync, readlinkSync } from 'node:fs'
import type { Database } from 'bun:sqlite'
import { openDatabase, closeDatabase } from './db'
import { MIGRATIONS } from './migrations'
import { makeTempDbPath, removeTempDb } from '../test-context'

const synchrony = (db: Database): { journal_mode: string; synchronous: number } => ({
  ...(db.query('PRAGMA journal_mode').get() as { journal_mode: string }),
  ...(db.query('PRAGMA synchronous').get() as { synchronous: number })
})

function openHandlesFor(path: string): number {
  let count = 0
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) === path) count++
    } catch {}
  }
  return count
}

function seedTooNewSchema(path: string): void {
  const db = openDatabase(path)
  db.run('DELETE FROM schema_version')
  db.run('INSERT INTO schema_version (version) VALUES (?)', [MIGRATIONS.length + 1])
  db.close()
}

describe('openDatabase synchronous pragma', () => {
  test('defaults to FULL: WAL journal with synchronous 2', () => {
    const path = makeTempDbPath('db-sync-default')
    try {
      const db = openDatabase(path)
      expect(synchrony(db)).toEqual({ journal_mode: 'wal', synchronous: 2 })
      db.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('honours the NORMAL option: WAL journal with synchronous 1', () => {
    const path = makeTempDbPath('db-sync-normal')
    try {
      const db = openDatabase(path, { synchronous: 'NORMAL' })
      expect(synchrony(db)).toEqual({ journal_mode: 'wal', synchronous: 1 })
      db.close()
    } finally {
      removeTempDb(path)
    }
  })

  test('an explicit FULL option keeps synchronous 2', () => {
    const path = makeTempDbPath('db-sync-full')
    try {
      const db = openDatabase(path, { synchronous: 'FULL' })
      expect(synchrony(db)).toEqual({ journal_mode: 'wal', synchronous: 2 })
      db.close()
    } finally {
      removeTempDb(path)
    }
  })
})

describe('openDatabase handle cleanup on failed startup', () => {
  test('a too-new schema closes the handle, so repeated attempts leak no descriptors', () => {
    const path = makeTempDbPath('db-cleanup')
    try {
      seedTooNewSchema(path)
      const attempts = 25
      for (let i = 0; i < attempts; i++) {
        expect(() => openDatabase(path)).toThrow(/newer than this binary supports/)
      }
      expect(openHandlesFor(path)).toBe(0)
    } finally {
      removeTempDb(path)
    }
  })
})

describe('closeDatabase', () => {
  test('runs PRAGMA optimize before closing', () => {
    const calls: string[] = []
    const fake = {
      exec: (sql: string) => {
        calls.push(`exec:${sql}`)
      },
      close: () => {
        calls.push('close')
      }
    } as unknown as Database

    closeDatabase(fake)

    expect(calls).toEqual(['exec:PRAGMA optimize', 'close'])
  })

  test('still closes when PRAGMA optimize throws', () => {
    let closed = false
    const fake = {
      exec: () => {
        throw new Error('optimize exploded')
      },
      close: () => {
        closed = true
      }
    } as unknown as Database

    expect(() => closeDatabase(fake)).toThrow('optimize exploded')
    expect(closed).toBe(true)
  })

  test('closes a real handle so later queries fail', () => {
    const path = makeTempDbPath('db-close')
    try {
      const db = openDatabase(path)
      closeDatabase(db)
      expect(() => db.query('SELECT 1').get()).toThrow()
    } finally {
      removeTempDb(path)
    }
  })
})

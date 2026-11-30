import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DEFAULT_DB_PATH, SQLITE_BUSY_TIMEOUT_MS } from '../defaults'
import { MIGRATIONS } from './migrations'

const WAL_SWITCH_ATTEMPTS = 3
const WAL_SWITCH_RETRY_MS = 100

export const SQLITE_SYNCHRONOUS_MODES = Object.freeze(['FULL', 'NORMAL'] as const)
export type SqliteSynchronous = (typeof SQLITE_SYNCHRONOUS_MODES)[number]
export const DEFAULT_SQLITE_SYNCHRONOUS: SqliteSynchronous = 'FULL'

export interface OpenDatabaseOptions {
  synchronous?: SqliteSynchronous
}

export function openDatabase(path?: string, options?: OpenDatabaseOptions): Database {
  const dbPath = path ?? DEFAULT_DB_PATH
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
    enableWal(db)
    db.exec(`PRAGMA synchronous = ${options?.synchronous ?? DEFAULT_SQLITE_SYNCHRONOUS}`)
    db.exec('PRAGMA foreign_keys = ON')
    applyMigrations(db)
    return db
  } catch (err) {
    try {
      db.close()
    } catch {}
    throw err
  }
}

export function closeDatabase(db: Database): void {
  try {
    db.exec('PRAGMA optimize')
  } finally {
    db.close()
  }
}

function enableWal(db: Database) {
  let failure: Error | undefined
  for (let attempt = 1; attempt <= WAL_SWITCH_ATTEMPTS; attempt++) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      return
    } catch (err) {
      if (!isBusy(err)) throw err
      failure = err
      if (attempt < WAL_SWITCH_ATTEMPTS) Bun.sleepSync(WAL_SWITCH_RETRY_MS)
    }
  }
  const detail = failure?.message ?? 'database is locked'
  throw new Error(
    `SCHEMA: failed to switch to WAL after ${WAL_SWITCH_ATTEMPTS} attempts; original: ${detail}`
  )
}

function isBusy(err: unknown): err is Error {
  const code = err instanceof Error ? (err as { code?: string }).code : undefined
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY')
}

class SchemaTooNewError extends Error {
  constructor(current: number, supported: number) {
    super(
      `SCHEMA: database schema version ${current} is newer than this binary supports (${supported}); upgrade ziptask or restore the database from backup`
    )
  }
}

function applyMigrations(db: Database): void {
  const migrationCount = MIGRATIONS.length
  let current = 0
  let step = 0
  const migrate = db.transaction(() => {
    db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
    const row = db.query('SELECT version FROM schema_version LIMIT 1').get() as {
      version: number
    } | null
    current = row?.version ?? 0
    if (current === migrationCount) return
    if (current > migrationCount) throw new SchemaTooNewError(current, migrationCount)
    for (step = current; step < migrationCount; step++) {
      db.exec(MIGRATIONS[step])
    }
    db.run('DELETE FROM schema_version')
    db.run('INSERT INTO schema_version (version) VALUES (?)', [migrationCount])
  })
  try {
    migrate.immediate()
  } catch (err) {
    if (err instanceof SchemaTooNewError) throw err
    const detail = err instanceof Error ? `${err.message}` : String(err)
    throw new Error(
      `SCHEMA: migration to version ${migrationCount} failed at step ${step + 1} (from ${current}); original: ${detail}`
    )
  }
}

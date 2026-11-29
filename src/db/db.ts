import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DEFAULT_DB_PATH, SQLITE_BUSY_TIMEOUT_MS } from '../defaults'
import { MIGRATIONS } from './migrations'

export function openDatabase(path?: string): Database {
  const dbPath = path ?? DEFAULT_DB_PATH
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`)
  db.exec('PRAGMA foreign_keys = ON')
  applyMigrations(db)
  return db
}

export function closeDatabase(db: Database): void {
  db.close()
}

function applyMigrations(db: Database): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)')
  const row = db.query('SELECT version FROM schema_version LIMIT 1').get() as {
    version: number
  } | null
  const current = row?.version ?? 0
  const migrationCount = MIGRATIONS.length
  if (current === migrationCount) return
  if (current > migrationCount) {
    throw new Error(
      `SCHEMA: database schema version ${current} is newer than this binary supports (${migrationCount}); upgrade ziptask or restore the database from backup`
    )
  }
  let step = current
  const migrate = db.transaction(() => {
    for (step = current; step < migrationCount; step++) {
      db.exec(MIGRATIONS[step])
    }
    db.run('DELETE FROM schema_version')
    db.run('INSERT INTO schema_version (version) VALUES (?)', [migrationCount])
  })
  try {
    migrate()
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `SCHEMA: migration to version ${migrationCount} failed at step ${step + 1} (from ${current}); original: ${detail}`
    )
  }
}

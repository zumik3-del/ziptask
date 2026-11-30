import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { makeTempDbPath, removeTempDb } from '../test-context'
import { openDatabase } from './db'
import { MIGRATIONS } from './migrations'

const TMP = '/tmp/opencode'
const WORKERS = 12
const ROUNDS = 3

const WORKER_SOURCE = `
import { existsSync, writeFileSync } from 'node:fs'
import { openDatabase } from ${JSON.stringify(resolve(import.meta.dir, 'db.ts'))}
const [dbPath, readyPath, startFlag] = process.argv.slice(2)
writeFileSync(readyPath, '')
const deadline = Date.now() + 20000
while (!existsSync(startFlag)) {
  if (Date.now() > deadline) {
    console.error('worker barrier timeout')
    process.exit(3)
  }
  Bun.sleepSync(5)
}
try {
  const db = openDatabase(dbPath)
  db.close()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
`

type WorkerResult = { code: number | null; stderr: string }

type SchemaSnapshot = {
  versions: number[]
  objects: { type: string; name: string }[]
  integrity: unknown
  journal: unknown
}

let workDir: string
let scriptPath: string
let workerSeq = 0

beforeEach(() => {
  workerSeq = 0
  mkdirSync(TMP, { recursive: true })
  workDir = join(TMP, `db-bootstrap-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(workDir, { recursive: true })
  scriptPath = join(workDir, 'worker.ts')
  writeFileSync(scriptPath, WORKER_SOURCE)
})

afterEach(() => {
  try {
    rmSync(workDir, { recursive: true })
  } catch {}
})

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('ZIPTASK_')) env[key] = value
  }
  return env
}

function spawnWorker(dbPath: string, readyPath: string, startFlag: string): Promise<WorkerResult> {
  return new Promise((done) => {
    const child = spawn(process.execPath, ['run', scriptPath, dbPath, readyPath, startFlag], {
      env: childEnv(),
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.on('error', (err) => {
      clearTimeout(timer)
      done({ code: null, stderr: err.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, stderr })
    })
  })
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for workers to reach the barrier')
    await Bun.sleep(10)
  }
}

async function concurrentOpen(dbPath: string): Promise<WorkerResult[]> {
  const batch = workerSeq++
  const startFlag = join(workDir, `start-${batch}`)
  const readyPaths = Array.from({ length: WORKERS }, (_, i) => join(workDir, `ready-${batch}-${i}`))
  const all = Promise.all(readyPaths.map((readyPath) => spawnWorker(dbPath, readyPath, startFlag)))
  await waitFor(() => readyPaths.every((readyPath) => existsSync(readyPath)), 20_000)
  writeFileSync(startFlag, '')
  return all
}

function firstValue(row: unknown): unknown {
  const values = Object.values((row ?? {}) as Record<string, unknown>)
  return values[0]
}

function schemaSnapshot(path: string): SchemaSnapshot {
  const db = new Database(path)
  try {
    return {
      versions: (db.query('SELECT version FROM schema_version').all() as { version: number }[]).map(
        (row) => row.version
      ),
      objects: db.query('SELECT type, name FROM sqlite_master ORDER BY type, name').all() as {
        type: string
        name: string
      }[],
      integrity: firstValue(db.query('PRAGMA integrity_check').get()),
      journal: firstValue(db.query('PRAGMA journal_mode').get())
    }
  } finally {
    db.close()
  }
}

function failuresOf(results: WorkerResult[]): string[] {
  return results
    .filter((result) => result.code !== 0)
    .map((result) => `exit ${result.code}: ${result.stderr.trim()}`)
}

describe('concurrent DB bootstrap', () => {
  test('every concurrent opener of one fresh path succeeds and migrations run exactly once', async () => {
    const referencePath = makeTempDbPath('bootstrap-reference')
    openDatabase(referencePath).close()
    const reference = schemaSnapshot(referencePath)
    removeTempDb(referencePath)
    expect(reference.versions).toEqual([MIGRATIONS.length])

    for (let round = 1; round <= ROUNDS; round++) {
      const dbPath = makeTempDbPath(`bootstrap-race-${round}`)
      try {
        const results = await concurrentOpen(dbPath)
        expect(failuresOf(results)).toEqual([])

        const snapshot = schemaSnapshot(dbPath)
        expect(snapshot.versions).toEqual([MIGRATIONS.length])
        expect(snapshot.objects).toEqual(reference.objects)
        expect(snapshot.integrity).toBe('ok')
        expect(snapshot.journal).toBe('wal')
      } finally {
        removeTempDb(dbPath)
      }
    }
  }, 120_000)

  test('concurrent opens of an already-migrated path all succeed', async () => {
    const dbPath = makeTempDbPath('bootstrap-ready')
    try {
      openDatabase(dbPath).close()
      const results = await concurrentOpen(dbPath)
      expect(failuresOf(results)).toEqual([])
      expect(schemaSnapshot(dbPath).versions).toEqual([MIGRATIONS.length])
    } finally {
      removeTempDb(dbPath)
    }
  }, 60_000)
})

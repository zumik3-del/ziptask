import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadSettings, parseCliArgs, DEFAULTS, setNested, type Settings } from './config'
import {
  normalizeAllowedHosts,
  normalizeAllowedOrigins,
  nonLoopbackBindRefusal,
  resolveAllowedHosts,
  resolveAllowedOrigins
} from './config'
import { createLogger } from './logger'
import { TaskService } from './core/service'
import { taskStoreStubs } from './test-context'

const TMP = '/tmp/opencode'

const rawLevel = (s: Settings): string => s.logging.level

function writeSettingsJson(dir: string, content: object): string {
  const path = join(dir, 'settings.json')
  writeFileSync(path, JSON.stringify(content))
  return path
}

let testDir: string

beforeEach(() => {
  mkdirSync(TMP, { recursive: true })
  testDir = join(TMP, `config-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(testDir, { recursive: true })
})

afterEach(() => {
  try {
    rmSync(testDir, { recursive: true })
  } catch {}
})

describe('loadSettings defaults', () => {
  test('returns all defaults when no opts provided', () => {
    const s = loadSettings({ env: {}, argv: ['node'] })
    expect(s).toEqual({
      dbPath: DEFAULTS.dbPath,
      sqlite: { ...DEFAULTS.sqlite },
      host: DEFAULTS.host,
      port: DEFAULTS.port,
      leaseTtlMin: DEFAULTS.leaseTtlMin,
      maxAttempts: DEFAULTS.maxAttempts,
      reapCooldownSec: DEFAULTS.reapCooldownSec,
      autoClaimCeiling: DEFAULTS.autoClaimCeiling,
      http: { ...DEFAULTS.http },
      defaults: { ...DEFAULTS.defaults },
      logging: { ...DEFAULTS.logging },
      auditLog: DEFAULTS.auditLog
    })
  })

  test('returns all defaults with empty env and empty argv', () => {
    const s = loadSettings({ env: {}, argv: [] })
    expect(s.dbPath).toBe('./data/ziptask.db')
    expect(s.host).toBe('127.0.0.1')
    expect(s.port).toBe(0)
    expect(s.leaseTtlMin).toBe(15)
    expect(s.maxAttempts).toBe(3)
    expect(s.reapCooldownSec).toBe(60)
    expect(s.autoClaimCeiling).toBe(10000)
    expect(s.http.maxSessions).toBe(100)
    expect(s.http.sessionTtlMs).toBe(3_600_000)
    expect(s.defaults.priority).toBe('p2')
    expect(s.defaults.reporter).toBe('system')
    expect(s.defaults.listLimit).toBe(50)
    expect(s.defaults.timelineLimit).toBe(20)
    expect(s.defaults.queueLimit).toBe(100)
    expect(s.logging.level).toBe('info')
    expect(s.auditLog).toBe(true)
  })
})

describe('loadSettings settings.json', () => {
  test('applies values from settings.json via opts.path', () => {
    const settingsPath = writeSettingsJson(testDir, {
      dbPath: '/tmp/my.db',
      host: '0.0.0.0',
      port: 8080,
      leaseTtlMin: 30,
      maxAttempts: 5,
      http: { maxSessions: 200, sessionTtlMs: 1_800_000 },
      defaults: {
        priority: 'p0',
        reporter: 'human',
        listLimit: 10,
        timelineLimit: 20,
        queueLimit: 5
      }
    })
    const s = loadSettings({ path: settingsPath, env: {}, argv: [] })
    expect(s.dbPath).toBe('/tmp/my.db')
    expect(s.host).toBe('0.0.0.0')
    expect(s.port).toBe(8080)
    expect(s.leaseTtlMin).toBe(30)
    expect(s.maxAttempts).toBe(5)
    expect(s.http.maxSessions).toBe(200)
    expect(s.http.sessionTtlMs).toBe(1_800_000)
    expect(s.defaults.priority).toBe('p0')
    expect(s.defaults.reporter).toBe('human')
    expect(s.defaults.listLimit).toBe(10)
    expect(s.defaults.timelineLimit).toBe(20)
    expect(s.defaults.queueLimit).toBe(5)
  })

  test('applies partial settings.json (missing fields keep defaults)', () => {
    const settingsPath = writeSettingsJson(testDir, { port: 9999 })
    const s = loadSettings({ path: settingsPath, env: {}, argv: [] })
    expect(s.port).toBe(9999)
    expect(s.dbPath).toBe(DEFAULTS.dbPath)
    expect(s.leaseTtlMin).toBe(DEFAULTS.leaseTtlMin)
  })

  test('accepts every logging.level, warn included', () => {
    for (const level of ['off', 'error', 'warn', 'info', 'debug'] as const) {
      const settingsPath = writeSettingsJson(testDir, { logging: { level } })
      expect(loadSettings({ path: settingsPath, env: {}, argv: [] }).logging.level).toBe(level)
    }
  })
})

describe('loadSettings env overrides', () => {
  test('ZIPTASK_* env vars override settings.json', () => {
    const settingsPath = writeSettingsJson(testDir, { dbPath: '/tmp/file.db', port: 7000 })
    const env = {
      ZIPTASK_DB: '/tmp/env.db',
      ZIPTASK_HOST: '10.0.0.1',
      ZIPTASK_PORT: '7777',
      ZIPTASK_LEASE_TTL_MIN: '45'
    }
    const s = loadSettings({ path: settingsPath, env, argv: [] })
    expect(s.dbPath).toBe('/tmp/env.db')
    expect(s.host).toBe('10.0.0.1')
    expect(s.port).toBe(7777)
    expect(s.leaseTtlMin).toBe(45)
    expect(s.port).not.toBe(7000)
  })

  test('env overrides defaults when no settings file', () => {
    const s = loadSettings({
      env: { ZIPTASK_DB: '/tmp/no-file.db', ZIPTASK_PORT: '1234' },
      argv: []
    })
    expect(s.dbPath).toBe('/tmp/no-file.db')
    expect(s.port).toBe(1234)
    expect(s.host).toBe(DEFAULTS.host)
  })

  test('ZIPTASK_MAX_ATTEMPTS env var overrides default maxAttempts', () => {
    const s = loadSettings({ env: { ZIPTASK_MAX_ATTEMPTS: '7' }, argv: [] })
    expect(s.maxAttempts).toBe(7)
  })

  test('all nested ENV_MAPPINGS entries override via env', () => {
    const s = loadSettings({
      env: {
        ZIPTASK_HTTP_MAX_SESSIONS: '200',
        ZIPTASK_HTTP_SESSION_TTL_MS: '1800000',
        ZIPTASK_DEFAULTS_PRIORITY: 'p0',
        ZIPTASK_DEFAULTS_REPORTER: 'human',
        ZIPTASK_DEFAULTS_LIST_LIMIT: '10',
        ZIPTASK_DEFAULTS_TIMELINE_LIMIT: '20',
        ZIPTASK_DEFAULTS_QUEUE_LIMIT: '5'
      },
      argv: []
    })
    expect(s.http.maxSessions).toBe(200)
    expect(s.http.sessionTtlMs).toBe(1_800_000)
    expect(s.defaults.priority).toBe('p0')
    expect(s.defaults.reporter).toBe('human')
    expect(s.defaults.listLimit).toBe(10)
    expect(s.defaults.timelineLimit).toBe(20)
    expect(s.defaults.queueLimit).toBe(5)
  })

  test('invalid int env value is skipped (NaN)', () => {
    const s = loadSettings({ env: { ZIPTASK_PORT: 'not-a-number' }, argv: [] })
    expect(s.port).toBe(DEFAULTS.port)
  })

  test('invalid int env value is reported to the warn sink', () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const s = loadSettings({
      env: { ZIPTASK_PORT: 'not-a-number' },
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.port).toBe(DEFAULTS.port)
    expect(warnings).toEqual([
      { message: 'ignoring invalid ZIPTASK_PORT value', fields: { value: 'not-a-number' } }
    ])
  })

  test('a negative int env value is ignored like any other non-decimal, not applied', () => {
    const warnings: string[] = []
    const s = loadSettings({
      env: { ZIPTASK_PORT: '-1' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(s.port).toBe(DEFAULTS.port)
    expect(warnings).toEqual(['ignoring invalid ZIPTASK_PORT value'])
  })

  test('every non-positive int env var is refused and named', () => {
    const cases: Array<[string, string]> = [
      ['ZIPTASK_LEASE_TTL_MIN', 'leaseTtlMin'],
      ['ZIPTASK_MAX_ATTEMPTS', 'maxAttempts'],
      ['ZIPTASK_REAP_COOLDOWN_SEC', 'reapCooldownSec'],
      ['ZIPTASK_AUTO_CLAIM_CEILING', 'autoClaimCeiling'],
      ['ZIPTASK_HTTP_MAX_SESSIONS', 'http.maxSessions'],
      ['ZIPTASK_HTTP_SESSION_TTL_MS', 'http.sessionTtlMs'],
      ['ZIPTASK_DEFAULTS_LIST_LIMIT', 'defaults.listLimit'],
      ['ZIPTASK_DEFAULTS_TIMELINE_LIMIT', 'defaults.timelineLimit'],
      ['ZIPTASK_DEFAULTS_QUEUE_LIMIT', 'defaults.queueLimit']
    ]
    for (const [envName, path] of cases) {
      const err = (() => {
        try {
          loadSettings({ env: { [envName]: '0' }, argv: [] })
          return ''
        } catch (e) {
          return (e as Error).message
        }
      })()
      expect(err).toContain(`Invalid configuration after env overrides: ${path}: `)
    }
  })

  test('an invalid priority enum from env is refused with the key named', () => {
    expect(() => loadSettings({ env: { ZIPTASK_DEFAULTS_PRIORITY: 'p9' }, argv: [] })).toThrow(
      /Invalid configuration after env overrides: defaults\.priority: /
    )
  })

  test('an env override above settings.json is still validated against the schema', () => {
    const settingsPath = writeSettingsJson(testDir, { port: 7000, defaults: { priority: 'p1' } })
    expect(() =>
      loadSettings({ path: settingsPath, env: { ZIPTASK_HTTP_MAX_SESSIONS: '0' }, argv: [] })
    ).toThrow(/Invalid configuration after env overrides: http\.maxSessions: /)
    expect(() =>
      loadSettings({ path: settingsPath, env: { ZIPTASK_DEFAULTS_PRIORITY: 'p9' }, argv: [] })
    ).toThrow(/Invalid configuration after env overrides: defaults\.priority: /)
    expect(loadSettings({ path: settingsPath, env: { ZIPTASK_PORT: '8080' }, argv: [] }).port).toBe(
      8080
    )
  })

  test('all-valid env overrides pass the post-merge validation', () => {
    const s = loadSettings({
      env: { ZIPTASK_PORT: '0', ZIPTASK_DEFAULTS_PRIORITY: 'p0', ZIPTASK_AUDIT_LOG: 'false' },
      argv: []
    })
    expect(s.port).toBe(0)
    expect(s.defaults.priority).toBe('p0')
    expect(s.auditLog).toBe(false)
  })

  test('a valid env value emits no warning', () => {
    const warnings: string[] = []
    loadSettings({
      env: { ZIPTASK_PORT: '1234' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(warnings).toEqual([])
  })

  test('ZIPTASK_LOG_LEVEL overrides logging level (error/warn/debug/off)', () => {
    expect(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'error' }, argv: [] }).logging.level).toBe(
      'error'
    )
    expect(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'warn' }, argv: [] }).logging.level).toBe(
      'warn'
    )
    expect(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'debug' }, argv: [] }).logging.level).toBe(
      'debug'
    )
    expect(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'off' }, argv: [] }).logging.level).toBe('off')
  })

  test('ZIPTASK_LOG_LEVEL is passed through raw, neither validated nor normalized', () => {
    expect(rawLevel(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'warn' }, argv: [] }))).toBe('warn')
    expect(rawLevel(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'verbose' }, argv: [] }))).toBe(
      'verbose'
    )
    expect(rawLevel(loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'WARN' }, argv: [] }))).toBe('WARN')
    expect(rawLevel(loadSettings({ env: {}, argv: [] }))).toBe('info')
  })

  test('an unknown ZIPTASK_LOG_LEVEL still overrides settings.json rather than being skipped', () => {
    const settingsPath = writeSettingsJson(testDir, { logging: { level: 'debug' } })
    const s = loadSettings({ path: settingsPath, env: { ZIPTASK_LOG_LEVEL: 'verbose' }, argv: [] })
    expect(rawLevel(s)).toBe('verbose')
  })

  test('env overrides settings.json for logging.level', () => {
    const settingsPath = writeSettingsJson(testDir, { logging: { level: 'debug' } })
    const s = loadSettings({ path: settingsPath, env: { ZIPTASK_LOG_LEVEL: 'warn' }, argv: [] })
    expect(s.logging.level).toBe('warn')
  })

  test('legacy ZIPTASK_LOGGING_LEVEL is ignored', () => {
    const s = loadSettings({ env: { ZIPTASK_LOGGING_LEVEL: 'debug' }, argv: [] })
    expect(s.logging.level).toBe('info')
  })

  test('env overrides settings.json for nested keys', () => {
    const settingsPath = writeSettingsJson(testDir, {
      http: { maxSessions: 50, sessionTtlMs: 600_000 },
      defaults: {
        priority: 'p3',
        reporter: 'system',
        listLimit: 99,
        timelineLimit: 99,
        queueLimit: 99
      }
    })
    const s = loadSettings({
      path: settingsPath,
      env: {
        ZIPTASK_HTTP_MAX_SESSIONS: '1',
        ZIPTASK_DEFAULTS_PRIORITY: 'p1'
      },
      argv: []
    })
    expect(s.http.maxSessions).toBe(1)
    expect(s.http.sessionTtlMs).toBe(600_000)
    expect(s.defaults.priority).toBe('p1')
    expect(s.defaults.reporter).toBe('system')
  })
})

describe('strict env int parsing', () => {
  test('a decimal int with trailing junk is ignored, warned about, and the lower layer survives', () => {
    const settingsPath = writeSettingsJson(testDir, { port: 7000 })
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const s = loadSettings({
      path: settingsPath,
      env: { ZIPTASK_PORT: '3005abc' },
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.port).toBe(7000)
    expect(warnings).toEqual([
      { message: 'ignoring invalid ZIPTASK_PORT value', fields: { value: '3005abc' } }
    ])
  })

  test('padded, fractional and letter-O values are ignored and only warned about', () => {
    const settingsPath = writeSettingsJson(testDir, { port: 7000 })
    for (const value of [' 42 ', '1.9', '1O0']) {
      const warnings: string[] = []
      const s = loadSettings({
        path: settingsPath,
        env: { ZIPTASK_PORT: value },
        argv: [],
        warn: (message) => warnings.push(message)
      })
      expect(s.port).toBe(7000)
      expect(warnings).toEqual(['ignoring invalid ZIPTASK_PORT value'])
    }
  })

  test('a plain integer and zero are accepted without a warning', () => {
    const warnings: string[] = []
    const env = { ZIPTASK_PORT: '0', ZIPTASK_MAX_ATTEMPTS: '42', ZIPTASK_REAP_COOLDOWN_SEC: '007' }
    const s = loadSettings({ env, argv: [], warn: (message) => warnings.push(message) })
    expect(s.port).toBe(0)
    expect(s.maxAttempts).toBe(42)
    expect(s.reapCooldownSec).toBe(7)
    expect(warnings).toEqual([])
  })
})

describe('strict env bool parsing', () => {
  test('true and false are accepted in any case', () => {
    for (const [raw, expected] of [
      ['true', true],
      ['TRUE', true],
      ['True', true],
      ['false', false],
      ['FALSE', false],
      ['False', false]
    ] as const) {
      const warnings: string[] = []
      const s = loadSettings({
        env: { ZIPTASK_AUDIT_LOG: raw },
        argv: [],
        warn: (message) => warnings.push(message)
      })
      expect(s.auditLog).toBe(expected)
      expect(warnings).toEqual([])
    }
  })

  test('ZIPTASK_AUDIT_LOG=TRUE parses, so audit stays on even over a false settings.json value', () => {
    const settingsPath = writeSettingsJson(testDir, { auditLog: false })
    const warnings: string[] = []
    const s = loadSettings({
      path: settingsPath,
      env: { ZIPTASK_AUDIT_LOG: 'TRUE' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(s.auditLog).toBe(true)
    expect(warnings).toEqual([])
  })

  test('1, yes and empty are ignored with a warning, keeping the lower layer', () => {
    const settingsPath = writeSettingsJson(testDir, { auditLog: false })
    for (const value of ['1', 'yes', '']) {
      const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
      const s = loadSettings({
        path: settingsPath,
        env: { ZIPTASK_AUDIT_LOG: value },
        argv: [],
        warn: (message, fields) => warnings.push({ message, fields })
      })
      expect(s.auditLog).toBe(false)
      expect(warnings).toEqual([
        { message: 'ignoring invalid ZIPTASK_AUDIT_LOG value', fields: { value } }
      ])
    }
  })
})

describe('ZIPTASK_LOG_LEVEL hand-off to the logger', () => {
  test('the raw invalid value reaches createLogger, which warns once and then gates at info', () => {
    const chunks: string[] = []
    const writeSpy = spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      if (typeof chunk === 'string') chunks.push(chunk)
      return true
    })
    const records = (): Record<string, unknown>[] =>
      chunks.map((line) => JSON.parse(line) as Record<string, unknown>)

    try {
      const settings = loadSettings({ env: { ZIPTASK_LOG_LEVEL: 'verbose' }, argv: [] })
      const log = createLogger('app', settings.logging.level)

      expect(
        records().map((r) => ({
          level: r.level,
          logger: r.logger,
          msg: r.msg,
          requested: r.requested
        }))
      ).toEqual([
        {
          level: 'warn',
          logger: 'app',
          msg: 'unknown log level requested, falling back to info',
          requested: 'verbose'
        }
      ])

      chunks.length = 0
      log.info('kept')
      log.debug('suppressed')
      expect(records().map((r) => ({ level: r.level, msg: r.msg }))).toEqual([
        { level: 'info', msg: 'kept' }
      ])
    } finally {
      writeSpy.mockRestore()
    }
  })
})

describe('parseCliArgs (#2578)', () => {
  test('an argv with no flags yields every boolean false and no settings path', () => {
    expect(parseCliArgs(['node', 'src/index.ts'])).toEqual({
      stdio: false,
      version: false,
      help: false
    })
  })

  test('--stdio, --version and --help are each recognised on their own', () => {
    expect(parseCliArgs(['node', '--stdio']).stdio).toBe(true)
    expect(parseCliArgs(['node', '--version']).version).toBe(true)
    expect(parseCliArgs(['node', '--help']).help).toBe(true)
  })

  test('boolean flags combine and leave the unrequested ones false', () => {
    expect(parseCliArgs(['node', '--stdio', '--version', '--help'])).toEqual({
      stdio: true,
      version: true,
      help: true
    })
    expect(parseCliArgs(['node', '--version'])).toEqual({
      stdio: false,
      version: true,
      help: false
    })
  })

  test('positional arguments are ignored rather than refused', () => {
    expect(parseCliArgs(['node', 'src/index.ts', 'some-positional'])).toEqual({
      stdio: false,
      version: false,
      help: false
    })
  })

  test('--settings <path> and --settings=<path> both record the path', () => {
    expect(parseCliArgs(['node', '--settings', 'a.json']).settingsPath).toBe('a.json')
    expect(parseCliArgs(['node', '--settings=a.json']).settingsPath).toBe('a.json')
  })

  test('--settings does not swallow the following flag', () => {
    expect(() => parseCliArgs(['node', '--settings', '--stdio'])).toThrow(
      /^Missing path for --settings \(got '--stdio'\)$/
    )
    expect(parseCliArgs(['node', '--stdio', '--settings', 'a.json'])).toEqual({
      stdio: true,
      version: false,
      help: false,
      settingsPath: 'a.json'
    })
  })

  test('a missing or empty --settings value throws Missing path for --settings', () => {
    expect(() => parseCliArgs(['node', '--settings'])).toThrow(/^Missing path for --settings$/)
    expect(() => parseCliArgs(['node', '--settings='])).toThrow(/^Missing path for --settings$/)
  })

  test('a flag-like --settings= value is refused instead of read as a path', () => {
    expect(() => parseCliArgs(['node', '--settings=--version'])).toThrow(
      /^Missing path for --settings \(got '--version'\)$/
    )
  })

  test('an unrecognised flag is refused by name with the help hint', () => {
    expect(() => parseCliArgs(['node', '--setings', 'x.json'])).toThrow(
      /^Unknown flag: --setings \(try --help\)$/
    )
    expect(() => parseCliArgs(['node', '-x'])).toThrow(/^Unknown flag: -x \(try --help\)$/)
  })

  test('a recognised flag error wins over a later unknown flag', () => {
    expect(() => parseCliArgs(['node', '--settings', '--bogus'])).toThrow(
      /^Missing path for --settings \(got '--bogus'\)$/
    )
  })
})

describe('loadSettings settings path precedence (#2578)', () => {
  test('opts.path wins over --settings and ZIPTASK_SETTINGS', () => {
    const optsFile = writeSettingsJson(testDir, { dbPath: '/tmp/opts-path-wins.db' })
    const cliFile = join(testDir, 'cli-settings.json')
    writeFileSync(cliFile, JSON.stringify({ dbPath: '/tmp/cli-path-loses.db' }))
    const envFile = join(testDir, 'env-settings-precedence.json')
    writeFileSync(envFile, JSON.stringify({ dbPath: '/tmp/env-path-loses.db' }))
    const s = loadSettings({
      path: optsFile,
      env: { ZIPTASK_SETTINGS: envFile },
      argv: ['node', '--settings', cliFile]
    })
    expect(s.dbPath).toBe('/tmp/opts-path-wins.db')
  })
})

describe('loadSettings CLI flag', () => {
  test('--settings flag overrides env ZIPTASK_SETTINGS', () => {
    const cliPath = writeSettingsJson(testDir, { dbPath: '/tmp/cli.db' })
    const envPath = join(testDir, 'env-settings.json')
    writeFileSync(envPath, JSON.stringify({ dbPath: '/tmp/env-file.db' }))
    const env = { ZIPTASK_SETTINGS: envPath }
    const s = loadSettings({ env, argv: ['node', '--settings', cliPath] })
    expect(s.dbPath).toBe('/tmp/cli.db')
  })

  test('--settings takes precedence over env ZIPTASK_SETTINGS for port', () => {
    const cliPath = writeSettingsJson(testDir, { port: 5555 })
    const envFile = join(testDir, 'env-settings.json')
    writeFileSync(envFile, JSON.stringify({ port: 6666 }))
    const env = { ZIPTASK_SETTINGS: envFile }
    const s = loadSettings({ env, argv: ['node', '--settings', cliPath] })
    expect(s.port).toBe(5555)
  })

  test('a bare --settings throws instead of falling back to ZIPTASK_SETTINGS or defaults', () => {
    const envFile = join(testDir, 'env-settings.json')
    writeFileSync(envFile, JSON.stringify({ port: 6666 }))
    const env = { ZIPTASK_SETTINGS: envFile }
    expect(() => loadSettings({ env, argv: ['node', '--settings'] })).toThrow(
      /Missing path for --settings/
    )
    expect(() => loadSettings({ env: {}, argv: ['node', '--settings'] })).toThrow(
      /Missing path for --settings/
    )
  })

  test('a flag-like --settings value throws instead of being read as a file', () => {
    expect(() => loadSettings({ env: {}, argv: ['node', '--settings', '--stdio'] })).toThrow(
      /Missing path for --settings \(got '--stdio'\)/
    )
    expect(() => loadSettings({ env: {}, argv: ['node', '--settings', ''] })).toThrow(
      /Missing path for --settings/
    )
  })

  test('--settings with a positional path still works', () => {
    const cliPath = writeSettingsJson(testDir, { port: 4321 })
    expect(loadSettings({ env: {}, argv: ['node', '--settings', cliPath] }).port).toBe(4321)
  })

  test('--settings=PATH has the same effect as the space-separated form', () => {
    const cliPath = writeSettingsJson(testDir, { port: 4321 })
    expect(loadSettings({ env: {}, argv: ['node', `--settings=${cliPath}`] }).port).toBe(4321)
    expect(loadSettings({ env: {}, argv: ['node', '--settings', cliPath] }).port).toBe(4321)
  })

  test('--settings=PATH overrides env ZIPTASK_SETTINGS', () => {
    const cliPath = writeSettingsJson(testDir, { dbPath: '/tmp/cli-equals.db' })
    const envFile = join(testDir, 'env-equals-settings.json')
    writeFileSync(envFile, JSON.stringify({ dbPath: '/tmp/env-equals.db' }))
    const s = loadSettings({
      env: { ZIPTASK_SETTINGS: envFile },
      argv: ['node', `--settings=${cliPath}`]
    })
    expect(s.dbPath).toBe('/tmp/cli-equals.db')
  })

  test('an empty or flag-like --settings= value throws instead of falling back', () => {
    expect(() => loadSettings({ env: {}, argv: ['node', '--settings='] })).toThrow(
      /Missing path for --settings/
    )
    expect(() => loadSettings({ env: {}, argv: ['node', '--settings=--stdio'] })).toThrow(
      /Missing path for --settings \(got '--stdio'\)/
    )
  })

  test('a missing --settings path is not masked by opts.path', () => {
    const envFile = join(testDir, 'env-settings.json')
    writeFileSync(envFile, JSON.stringify({ port: 6666 }))
    expect(() => loadSettings({ path: envFile, env: {}, argv: ['node', '--settings'] })).toThrow(
      /Missing path for --settings/
    )
  })
})

describe('loadSettings error cases', () => {
  test('invalid JSON throws clear error', () => {
    const badPath = join(testDir, 'bad.json')
    writeFileSync(badPath, '{ not valid json }}}')
    expect(() => loadSettings({ path: badPath, env: {}, argv: [] })).toThrow(
      /Invalid JSON in settings file/
    )
  })

  test('invalid schema shape throws clear zod validation error', () => {
    const badPath = writeSettingsJson(testDir, { port: -1 })
    expect(() => loadSettings({ path: badPath, env: {}, argv: [] })).toThrow(
      /Invalid settings.json/
    )
  })

  test('non-integer port in settings.json is rejected', () => {
    const badPath = writeSettingsJson(testDir, { port: 3.5 })
    expect(() => loadSettings({ path: badPath, env: {}, argv: [] })).toThrow(
      /Invalid settings.json/
    )
  })

  test('invalid priority enum in settings.json is rejected', () => {
    const badPath = writeSettingsJson(testDir, { defaults: { priority: 'p99' } })
    expect(() => loadSettings({ path: badPath, env: {}, argv: [] })).toThrow(
      /Invalid settings.json/
    )
  })

  test('an unknown logging.level in settings.json is rejected (no silent info fallback)', () => {
    for (const level of ['warning', 'verbose']) {
      const badPath = writeSettingsJson(testDir, { logging: { level } })
      expect(() => loadSettings({ path: badPath, env: {}, argv: [] })).toThrow(
        /Invalid settings.json/
      )
    }
  })
})

describe('leaseTtlMin cap', () => {
  test('1440 in settings.json is accepted', () => {
    const settingsPath = writeSettingsJson(testDir, { leaseTtlMin: 1440 })
    expect(loadSettings({ path: settingsPath, env: {}, argv: [] }).leaseTtlMin).toBe(1440)
  })

  test('a settings.json leaseTtlMin above 1440 fails validation', () => {
    const settingsPath = writeSettingsJson(testDir, { leaseTtlMin: 1441 })
    const message = (() => {
      try {
        loadSettings({ path: settingsPath, env: {}, argv: [] })
        return ''
      } catch (e) {
        return (e as Error).message
      }
    })()
    expect(message).toContain('Invalid settings.json')
    expect(message).toContain('leaseTtlMin')
    expect(message).toContain('<=1440')
  })

  test('1440 from env is accepted', () => {
    expect(loadSettings({ env: { ZIPTASK_LEASE_TTL_MIN: '1440' }, argv: [] }).leaseTtlMin).toBe(
      1440
    )
  })

  test('an env leaseTtlMin above 1440 fails the post-merge validation and names the key', () => {
    expect(() => loadSettings({ env: { ZIPTASK_LEASE_TTL_MIN: '1441' }, argv: [] })).toThrow(
      /Invalid configuration after env overrides: leaseTtlMin: /
    )
  })

  test('the env cap applies on top of a valid settings.json value', () => {
    const settingsPath = writeSettingsJson(testDir, { leaseTtlMin: 30 })
    expect(loadSettings({ path: settingsPath, env: {}, argv: [] }).leaseTtlMin).toBe(30)
    expect(() =>
      loadSettings({ path: settingsPath, env: { ZIPTASK_LEASE_TTL_MIN: '1441' }, argv: [] })
    ).toThrow(/Invalid configuration after env overrides: leaseTtlMin: /)
  })
})

describe('port bound', () => {
  const messageOf = (fn: () => unknown): string => {
    try {
      fn()
      return ''
    } catch (e) {
      return (e as Error).message
    }
  }

  test('0 and 65535 in settings.json are accepted', () => {
    for (const port of [0, 65535]) {
      const settingsPath = writeSettingsJson(testDir, { port })
      expect(loadSettings({ path: settingsPath, env: {}, argv: [] }).port).toBe(port)
    }
  })

  test('a settings.json port above 65535 fails validation and names the key', () => {
    for (const port of [65536, 70000]) {
      const settingsPath = writeSettingsJson(testDir, { port })
      const message = messageOf(() => loadSettings({ path: settingsPath, env: {}, argv: [] }))
      expect(message).toContain('Invalid settings.json')
      expect(message).toContain('port')
      expect(message).toContain('<=65535')
    }
  })

  test('0 and 65535 from ZIPTASK_PORT are accepted', () => {
    for (const port of ['0', '65535']) {
      expect(loadSettings({ env: { ZIPTASK_PORT: port }, argv: [] }).port).toBe(Number(port))
    }
  })

  test('a ZIPTASK_PORT above 65535 aborts in the documented env format', () => {
    for (const port of ['65536', '70000']) {
      expect(() => loadSettings({ env: { ZIPTASK_PORT: port }, argv: [] })).toThrow(
        /^Invalid configuration after env overrides: port: Too big: expected number to be <=65535$/
      )
    }
  })

  test('the env bound applies on top of a valid settings.json port', () => {
    const settingsPath = writeSettingsJson(testDir, { port: 3005 })
    expect(
      loadSettings({ path: settingsPath, env: { ZIPTASK_PORT: '65535' }, argv: [] }).port
    ).toBe(65535)
    expect(() =>
      loadSettings({ path: settingsPath, env: { ZIPTASK_PORT: '65536' }, argv: [] })
    ).toThrow(/^Invalid configuration after env overrides: port: /)
  })
})

describe('sqlite.synchronous', () => {
  test('defaults to FULL', () => {
    expect(loadSettings({ env: {}, argv: [] }).sqlite.synchronous).toBe('FULL')
  })

  test('settings.json resolves sqlite.synchronous', () => {
    const settingsPath = writeSettingsJson(testDir, { sqlite: { synchronous: 'NORMAL' } })
    expect(loadSettings({ path: settingsPath, env: {}, argv: [] }).sqlite.synchronous).toBe(
      'NORMAL'
    )
  })

  test('ZIPTASK_SQLITE_SYNCHRONOUS resolves both modes', () => {
    expect(
      loadSettings({ env: { ZIPTASK_SQLITE_SYNCHRONOUS: 'NORMAL' }, argv: [] }).sqlite.synchronous
    ).toBe('NORMAL')
    expect(
      loadSettings({ env: { ZIPTASK_SQLITE_SYNCHRONOUS: 'FULL' }, argv: [] }).sqlite.synchronous
    ).toBe('FULL')
  })

  test('the env var overrides settings.json', () => {
    const settingsPath = writeSettingsJson(testDir, { sqlite: { synchronous: 'FULL' } })
    expect(
      loadSettings({
        path: settingsPath,
        env: { ZIPTASK_SQLITE_SYNCHRONOUS: 'NORMAL' },
        argv: []
      }).sqlite.synchronous
    ).toBe('NORMAL')
  })

  test('an invalid settings.json value is refused and names the key', () => {
    const settingsPath = writeSettingsJson(testDir, { sqlite: { synchronous: 'TURBO' } })
    const message = (() => {
      try {
        loadSettings({ path: settingsPath, env: {}, argv: [] })
        return ''
      } catch (e) {
        return (e as Error).message
      }
    })()
    expect(message).toContain('Invalid settings.json')
    expect(message).toContain('synchronous')
  })

  test('an invalid env value aborts naming the key', () => {
    expect(() => loadSettings({ env: { ZIPTASK_SQLITE_SYNCHRONOUS: 'TURBO' }, argv: [] })).toThrow(
      /Invalid configuration after env overrides: sqlite\.synchronous: /
    )
  })
})

describe('maxAttempts flow', () => {
  test('loadSettings returns configured maxAttempts from settings.json', () => {
    const settingsPath = writeSettingsJson(testDir, { maxAttempts: 7 })
    const s = loadSettings({ path: settingsPath, env: {}, argv: [] })
    expect(s.maxAttempts).toBe(7)
  })

  test('maxAttempts from settings flows into TaskService insertTask', () => {
    const settingsPath = writeSettingsJson(testDir, { maxAttempts: 5 })
    const s = loadSettings({ path: settingsPath, env: {}, argv: [] })
    const svc = new TaskService(
      taskStoreStubs({
        insertTask: (t) => {
          expect(t.maxAttempts).toBe(5)
          return { id: 1, status: 'queued' }
        }
      }),
      { leaseTtlMin: s.leaseTtlMin, maxAttempts: s.maxAttempts, scope: 'test' }
    )

    const result = svc.createTask({ title: 'Flow test', reporter: 'tester' })
    expect(result.ok).toBe(true)
  })

  test('default maxAttempts is 3 when not configured', () => {
    const s = loadSettings({ env: {}, argv: [] })
    expect(s.maxAttempts).toBe(3)
    const svc = new TaskService(
      taskStoreStubs({
        insertTask: (t) => {
          expect(t.maxAttempts).toBe(3)
          return { id: 1, status: 'queued' }
        }
      }),
      { leaseTtlMin: s.leaseTtlMin, maxAttempts: s.maxAttempts, scope: 'test' }
    )

    const result = svc.createTask({ title: 'Default flow', reporter: 'tester' })
    expect(result.ok).toBe(true)
  })
})

describe('loadSettings env ZIPTASK_SETTINGS', () => {
  test('loads settings from env path when no CLI flag', () => {
    const envFile = join(testDir, 'env-only-settings.json')
    writeFileSync(envFile, JSON.stringify({ dbPath: '/tmp/env-only.db' }))
    const s = loadSettings({ env: { ZIPTASK_SETTINGS: envFile }, argv: ['node'] })
    expect(s.dbPath).toBe('/tmp/env-only.db')
  })
})

describe('setNested', () => {
  test('blocks dangerous and empty segments without mutating', () => {
    const obj: Record<string, unknown> = {}
    setNested(obj, '__proto__.x', 1)
    setNested(obj, 'a..b', 1)
    setNested(obj, '', 1)
    expect(obj).toEqual({})
  })

  test('creates missing intermediate objects', () => {
    const obj: Record<string, unknown> = {}
    setNested(obj, 'a.b.c', 42)
    expect(obj).toEqual({ a: { b: { c: 42 } } })
  })

  test('replaces non-plain intermediates', () => {
    const obj: Record<string, unknown> = { a: 7 }
    setNested(obj, 'a.b', 9)
    expect(obj).toEqual({ a: { b: 9 } })
  })

  test('creates missing intermediates with a null prototype', () => {
    const obj: Record<string, unknown> = {}
    setNested(obj, 'a.b.c', 42)
    expect(Object.getPrototypeOf(obj.a)).toBeNull()
    expect(Object.getPrototypeOf((obj.a as Record<string, unknown>).b)).toBeNull()
    expect((obj.a as Record<string, unknown>).b).toEqual({ c: 42 })
  })

  test('replaces a non-plain intermediate with a null-prototype object', () => {
    const obj: Record<string, unknown> = { a: 7 }
    setNested(obj, 'a.b', 9)
    expect(Object.getPrototypeOf(obj.a)).toBeNull()
    expect(obj.a).toEqual({ b: 9 })
  })

  test('does not leak the hardening into the caller-owned root on rejected paths', () => {
    const obj: Record<string, unknown> = {}
    setNested(obj, '__proto__.x', 1)
    setNested(obj, 'a..b', 1)
    setNested(obj, '', 1)
    expect(obj).toEqual({})
    expect(Object.getPrototypeOf(obj)).toBe(Object.prototype)
  })
})

describe('HTTP host and origin settings (#2738)', () => {
  test('loadSettings defaults the three new keys to an empty allowlist and no opt-in', () => {
    expect(DEFAULTS.http.allowedHosts).toEqual([])
    expect(DEFAULTS.http.allowedOrigins).toEqual([])
    expect(DEFAULTS.http.allowNonLoopbackBind).toBe(false)

    const s = loadSettings({ env: {}, argv: [] })
    expect(s.http.allowedHosts).toEqual([])
    expect(s.http.allowedOrigins).toEqual([])
    expect(s.http.allowNonLoopbackBind).toBe(false)
  })

  test('settings.json accepts the three keys and normalizes both lists', () => {
    const settingsPath = writeSettingsJson(testDir, {
      http: {
        allowedHosts: [' Example.Example:443 ', '*', ''],
        allowedOrigins: ['https://App.Example.com:8443'],
        allowNonLoopbackBind: true
      }
    })
    const s = loadSettings({ path: settingsPath, env: {}, argv: [] })
    expect(s.http.allowedHosts).toEqual(['example.example'])
    expect(s.http.allowedOrigins).toEqual(['app.example.com'])
    expect(s.http.allowNonLoopbackBind).toBe(true)
  })

  test('settings.json refuses a non-array allowlist and a non-boolean opt-in', () => {
    expect(() =>
      loadSettings({
        path: writeSettingsJson(testDir, { http: { allowedHosts: 'example.com' } }),
        env: {},
        argv: []
      })
    ).toThrow(/Invalid settings\.json/)
    expect(() =>
      loadSettings({
        path: writeSettingsJson(testDir, { http: { allowNonLoopbackBind: 'true' } }),
        env: {},
        argv: []
      })
    ).toThrow(/Invalid settings\.json/)
  })

  test('the list env vars split on commas, trim, lowercase, strip ports and drop empty and duplicate segments', () => {
    const s = loadSettings({
      env: { ZIPTASK_HTTP_ALLOWED_HOSTS: ' 192.168.1.93, Example.Example:443 ,, 192.168.1.93 , ' },
      argv: []
    })
    expect(s.http.allowedHosts).toEqual(['192.168.1.93', 'example.example'])
  })

  test('origin entries keep an extension scheme wildcard and drop unusable wildcards', () => {
    const s = loadSettings({
      env: {
        ZIPTASK_HTTP_ALLOWED_ORIGINS:
          'https://App.Example.com:8443, moz-extension://*, http://*, https://*, *'
      },
      argv: []
    })
    expect(s.http.allowedOrigins).toEqual(['app.example.com', 'moz-extension://*'])
  })

  test('an empty list value yields the empty list and emits no warning', () => {
    const warnings: string[] = []
    const s = loadSettings({
      env: { ZIPTASK_HTTP_ALLOWED_HOSTS: '', ZIPTASK_HTTP_ALLOWED_ORIGINS: ' , ' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(s.http.allowedHosts).toEqual([])
    expect(s.http.allowedOrigins).toEqual([])
    expect(warnings).toEqual([])
  })

  test('ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND follows the strict boolean rules', () => {
    expect(
      loadSettings({ env: { ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND: 'TRUE' }, argv: [] }).http
        .allowNonLoopbackBind
    ).toBe(true)
    expect(
      loadSettings({ env: { ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND: 'false' }, argv: [] }).http
        .allowNonLoopbackBind
    ).toBe(false)

    const warnings: string[] = []
    const invalid = loadSettings({
      env: { ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND: '1' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(invalid.http.allowNonLoopbackBind).toBe(false)
    expect(warnings).toEqual(['ignoring invalid ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND value'])
  })
})

describe('host and origin allowlist resolution (#2738)', () => {
  test('the loopback set is always present and cannot be removed', () => {
    expect(resolveAllowedHosts([])).toEqual(['localhost', '127.0.0.1', '[::1]'])
    expect(resolveAllowedHosts(['example.com'])).toEqual([
      'localhost',
      '127.0.0.1',
      '[::1]',
      'example.com'
    ])
    expect(resolveAllowedOrigins([])).toEqual(['localhost', '127.0.0.1', '[::1]'])
    expect(resolveAllowedOrigins(['app.example.com'])).toEqual([
      'localhost',
      '127.0.0.1',
      '[::1]',
      'app.example.com'
    ])
  })

  test('entries are port-agnostic and IPv6 entries keep their brackets', () => {
    expect(normalizeAllowedHosts(['Example.COM:443', '[::1]:8080', '127.0.0.1'])).toEqual([
      'example.com',
      '[::1]',
      '127.0.0.1'
    ])
    expect(normalizeAllowedOrigins(['https://App.Example.com:8443', 'localhost:5173'])).toEqual([
      'app.example.com',
      'localhost'
    ])
  })

  test('a wildcard entry never reaches the allowlist', () => {
    expect(normalizeAllowedHosts(['*'])).toEqual([])
    expect(normalizeAllowedOrigins(['*', 'http://*', 'https://*'])).toEqual([])
    expect(resolveAllowedOrigins(['moz-extension://*'])).toContain('moz-extension://*')
  })
})

describe('bind refusal hint and unusable allowlist entries (#2767)', () => {
  const REFUSAL_PREFIX = 'refusing to bind non-loopback host'

  test('a concrete non-loopback host is still refused with itself as the example entry', () => {
    const message = nonLoopbackBindRefusal('10.0.0.5', [], false)
    expect(message).toContain(REFUSAL_PREFIX)
    expect(message).toContain('set http.allowedHosts (e.g. ["10.0.0.5"])')
  })

  test('a wildcard bind is refused without pointing at the wildcard as an allowed host', () => {
    for (const host of ['0.0.0.0', '::', '[::]']) {
      const message = nonLoopbackBindRefusal(host, [], false) ?? ''
      expect(message).toContain(`${REFUSAL_PREFIX} '${host}'`)
      expect(message).toContain('client-facing hostnames')
      expect(message).not.toContain(`["${host}"]`)
      expect(message).not.toContain('e.g.')
      expect(message).toContain('http.allowNonLoopbackBind: true')
    }
  })

  test('the wildcard case is decided by the bound address, not by its spelling', () => {
    expect(nonLoopbackBindRefusal(' 0.0.0.0 ', [], false)).not.toContain('e.g.')
    expect(nonLoopbackBindRefusal('0:0:0:0:0:0:0:0', [], false)).not.toContain('e.g.')
    expect(nonLoopbackBindRefusal('0.0.0.1', [], false)).toContain('e.g. ["0.0.0.1"]')
  })

  test('a settings.json host entry with a scheme or path is dropped and reported', () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const settingsPath = writeSettingsJson(testDir, {
      http: {
        allowedHosts: ['http://example.com', 'app.example.com', 'https://example.com/#/app']
      }
    })
    const s = loadSettings({
      path: settingsPath,
      env: {},
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.http.allowedHosts).toEqual(['app.example.com'])
    expect(warnings).toEqual([
      {
        message: 'ignoring unusable http.allowedHosts entry',
        fields: { value: 'http://example.com' }
      },
      {
        message: 'ignoring unusable http.allowedHosts entry',
        fields: { value: 'https://example.com/#/app' }
      }
    ])
  })

  test('the same host entries are dropped and reported from the env variable', () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const s = loadSettings({
      env: {
        ZIPTASK_HTTP_ALLOWED_HOSTS: 'http://example.com, app.example.com, https://example.com/#/app'
      },
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.http.allowedHosts).toEqual(['app.example.com'])
    expect(warnings).toEqual([
      {
        message: 'ignoring unusable http.allowedHosts entry',
        fields: { value: 'http://example.com' }
      },
      {
        message: 'ignoring unusable http.allowedHosts entry',
        fields: { value: 'https://example.com/#/app' }
      }
    ])
  })

  test('a settings.json origin entry with a path is dropped and reported', () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const settingsPath = writeSettingsJson(testDir, {
      http: {
        allowedOrigins: ['https://example.com/app', 'https://app.example.com', 'localhost:5173']
      }
    })
    const s = loadSettings({
      path: settingsPath,
      env: {},
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.http.allowedOrigins).toEqual(['app.example.com', 'localhost'])
    expect(warnings).toEqual([
      {
        message: 'ignoring unusable http.allowedOrigins entry',
        fields: { value: 'https://example.com/app' }
      }
    ])
  })

  test('a path origin entry from the env variable is dropped and reported too', () => {
    const warnings: Array<{ message: string; fields: Record<string, unknown> }> = []
    const s = loadSettings({
      env: {
        ZIPTASK_HTTP_ALLOWED_ORIGINS:
          'https://example.com/app,https://app.example.com,moz-extension://*'
      },
      argv: [],
      warn: (message, fields) => warnings.push({ message, fields })
    })
    expect(s.http.allowedOrigins).toEqual(['app.example.com', 'moz-extension://*'])
    expect(warnings).toEqual([
      {
        message: 'ignoring unusable http.allowedOrigins entry',
        fields: { value: 'https://example.com/app' }
      }
    ])
  })

  test('an origin fragment is not a path, so it normalizes to its host without a warning', () => {
    const warnings: string[] = []
    const s = loadSettings({
      env: { ZIPTASK_HTTP_ALLOWED_ORIGINS: 'https://example.com/#/app' },
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(s.http.allowedOrigins).toEqual(['example.com'])
    expect(warnings).toEqual([])
  })

  test('usable entries, the loopback union and the wildcard are unaffected and unwarned', () => {
    const warnings: string[] = []
    const settingsPath = writeSettingsJson(testDir, {
      http: { allowedHosts: [' Example.COM:443 ', '*', ''], allowedOrigins: ['http://example.com'] }
    })
    const s = loadSettings({
      path: settingsPath,
      env: {},
      argv: [],
      warn: (message) => warnings.push(message)
    })
    expect(s.http.allowedHosts).toEqual(['example.com'])
    expect(s.http.allowedOrigins).toEqual(['example.com'])
    expect(resolveAllowedHosts(s.http.allowedHosts)).toEqual([
      'localhost',
      '127.0.0.1',
      '[::1]',
      'example.com'
    ])
    expect(warnings).toEqual([])
  })

  test('a dropped entry no longer lifts the bind refusal, a surviving one does', () => {
    const settingsPath = writeSettingsJson(testDir, {
      http: { allowedHosts: ['http://example.com'] }
    })
    const dropped = loadSettings({ path: settingsPath, env: {}, argv: [] })
    expect(dropped.http.allowedHosts).toEqual([])
    expect(nonLoopbackBindRefusal('0.0.0.0', dropped.http.allowedHosts, false)).toContain(
      REFUSAL_PREFIX
    )

    const survivor = loadSettings({
      env: { ZIPTASK_HTTP_ALLOWED_HOSTS: 'app.example.com' },
      argv: []
    })
    expect(nonLoopbackBindRefusal('0.0.0.0', survivor.http.allowedHosts, false)).toBeNull()
  })
})

describe('non-loopback bind refusal (#2738)', () => {
  test('every loopback spelling is accepted without a list or an opt-in', () => {
    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]', ' LOCALHOST ']) {
      expect(nonLoopbackBindRefusal(host, [], false)).toBeNull()
    }
  })

  test('a non-loopback host is refused with the key, the bound host and an example', () => {
    const message = nonLoopbackBindRefusal('10.0.0.5', [], false)
    expect(message).toContain("refusing to bind non-loopback host '10.0.0.5'")
    expect(message).toContain('http.allowedHosts')
    expect(message).toContain('["10.0.0.5"]')
    expect(message).toContain('http.allowNonLoopbackBind: true')
    expect(message).toContain('ZIPTASK_HTTP_ALLOWED_HOSTS')
    expect(message).toContain('ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND')
  })

  test('an explicit allowlist entry or the opt-in lifts the refusal', () => {
    expect(nonLoopbackBindRefusal('0.0.0.0', ['ziptask.example'], false)).toBeNull()
    expect(nonLoopbackBindRefusal('0.0.0.0', [], true)).toBeNull()
    expect(nonLoopbackBindRefusal('10.0.0.5', ['10.0.0.5'], false)).toBeNull()
  })

  test('a wildcard-only or empty allowlist does not lift the refusal', () => {
    expect(nonLoopbackBindRefusal('0.0.0.0', ['*'], false)).toContain('refusing to bind')
    expect(nonLoopbackBindRefusal('0.0.0.0', ['', '  '], false)).toContain('refusing to bind')
  })
})

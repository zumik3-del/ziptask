import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { localhostAllowedHostnames, localhostAllowedOrigins } from '@modelcontextprotocol/server'
import { z } from 'zod/v4'
import {
  DEFAULT_DB_PATH,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_LEASE_TTL_MIN,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_REAP_COOLDOWN_SEC,
  DEFAULT_AUTO_CLAIM_CEILING,
  DEFAULT_HTTP_MAX_SESSIONS,
  DEFAULT_HTTP_SESSION_TTL_MS,
  DEFAULT_PRIORITY,
  DEFAULT_REPORTER,
  DEFAULT_LIST_LIMIT,
  DEFAULT_TIMELINE_LIMIT,
  DEFAULT_QUEUE_LIMIT,
  DEFAULT_LOG_LEVEL,
  DEFAULT_AUDIT_LOG,
  LOG_LEVELS
} from './defaults'
import { normalizePriority, MAX_LEASE_TTL_MIN } from './core/tasks'
import { DEFAULT_SQLITE_SYNCHRONOUS, SQLITE_SYNCHRONOUS_MODES } from './db/db'
import { PRIORITY_INPUT } from './priority-input'
import type { LogFields } from './logger'

export const DEFAULTS = Object.freeze({
  dbPath: DEFAULT_DB_PATH,
  sqlite: { synchronous: DEFAULT_SQLITE_SYNCHRONOUS },
  host: DEFAULT_HOST,
  port: DEFAULT_PORT,
  leaseTtlMin: DEFAULT_LEASE_TTL_MIN,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
  reapCooldownSec: DEFAULT_REAP_COOLDOWN_SEC,
  autoClaimCeiling: DEFAULT_AUTO_CLAIM_CEILING,
  http: {
    maxSessions: DEFAULT_HTTP_MAX_SESSIONS,
    sessionTtlMs: DEFAULT_HTTP_SESSION_TTL_MS,
    allowedHosts: [] as string[],
    allowedOrigins: [] as string[],
    allowNonLoopbackBind: false
  },
  defaults: {
    priority: DEFAULT_PRIORITY,
    reporter: DEFAULT_REPORTER,
    listLimit: DEFAULT_LIST_LIMIT,
    timelineLimit: DEFAULT_TIMELINE_LIMIT,
    queueLimit: DEFAULT_QUEUE_LIMIT
  },
  logging: { level: DEFAULT_LOG_LEVEL },
  auditLog: DEFAULT_AUDIT_LOG
} as const)

function partialGroup<T extends z.ZodRawShape>(shape: T): z.ZodObject<z.ZodRawShape> {
  return z.object(shape).partial()
}

const LEAF = {
  dbPath: z.string(),
  sqlite: {
    synchronous: z.enum(SQLITE_SYNCHRONOUS_MODES)
  },
  host: z.string(),
  port: z.number().int().nonnegative().max(65535),
  leaseTtlMin: z.number().int().positive().max(MAX_LEASE_TTL_MIN),
  maxAttempts: z.number().int().positive(),
  reapCooldownSec: z.number().int().positive(),
  autoClaimCeiling: z.number().int().positive(),
  http: {
    maxSessions: z.number().int().positive(),
    sessionTtlMs: z.number().int().positive(),
    allowedHosts: z.array(z.string()),
    allowedOrigins: z.array(z.string()),
    allowNonLoopbackBind: z.boolean()
  },
  defaults: {
    reporter: z.string(),
    listLimit: z.number().int().positive(),
    timelineLimit: z.number().int().positive(),
    queueLimit: z.number().int().positive()
  },
  auditLog: z.boolean()
}

const { auditLog, ...leaves } = LEAF

const boundaries = {
  ...leaves,
  sqlite: partialGroup(LEAF.sqlite),
  http: partialGroup(LEAF.http),
  defaults: partialGroup({
    priority: PRIORITY_INPUT.optional().transform((value) => normalizePriority(value) ?? undefined),
    ...LEAF.defaults
  })
}

const SettingsSchema = z
  .object({
    ...boundaries,
    logging: partialGroup({ level: z.enum(LOG_LEVELS) }),
    auditLog
  })
  .partial()

const CompleteSettingsSchema = z.object({
  ...leaves,
  sqlite: z.object(LEAF.sqlite),
  http: z.object({
    ...LEAF.http,
    allowedHosts: z.array(z.string()).transform(normalizeAllowedHosts),
    allowedOrigins: z.array(z.string()).transform(normalizeAllowedOrigins)
  }),
  defaults: z.object({
    priority: PRIORITY_INPUT.transform((value) => normalizePriority(value) ?? DEFAULT_PRIORITY),
    ...LEAF.defaults
  }),
  logging: z.object({ level: z.string() }),
  auditLog
})

export type Settings = z.infer<typeof CompleteSettingsSchema>

export type EnvType = 'string' | 'int' | 'bool' | 'list'

export type EnvMapping = {
  env: string
  path: string
  type: EnvType
}

export const ENV_MAPPINGS: EnvMapping[] = [
  { env: 'ZIPTASK_DB', path: 'dbPath', type: 'string' },
  { env: 'ZIPTASK_SQLITE_SYNCHRONOUS', path: 'sqlite.synchronous', type: 'string' },
  { env: 'ZIPTASK_HOST', path: 'host', type: 'string' },
  { env: 'ZIPTASK_PORT', path: 'port', type: 'int' },
  { env: 'ZIPTASK_LEASE_TTL_MIN', path: 'leaseTtlMin', type: 'int' },
  { env: 'ZIPTASK_MAX_ATTEMPTS', path: 'maxAttempts', type: 'int' },
  { env: 'ZIPTASK_REAP_COOLDOWN_SEC', path: 'reapCooldownSec', type: 'int' },
  { env: 'ZIPTASK_AUTO_CLAIM_CEILING', path: 'autoClaimCeiling', type: 'int' },
  { env: 'ZIPTASK_HTTP_MAX_SESSIONS', path: 'http.maxSessions', type: 'int' },
  { env: 'ZIPTASK_HTTP_SESSION_TTL_MS', path: 'http.sessionTtlMs', type: 'int' },
  { env: 'ZIPTASK_HTTP_ALLOWED_HOSTS', path: 'http.allowedHosts', type: 'list' },
  { env: 'ZIPTASK_HTTP_ALLOWED_ORIGINS', path: 'http.allowedOrigins', type: 'list' },
  {
    env: 'ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND',
    path: 'http.allowNonLoopbackBind',
    type: 'bool'
  },
  { env: 'ZIPTASK_DEFAULTS_PRIORITY', path: 'defaults.priority', type: 'string' },
  { env: 'ZIPTASK_DEFAULTS_REPORTER', path: 'defaults.reporter', type: 'string' },
  { env: 'ZIPTASK_DEFAULTS_LIST_LIMIT', path: 'defaults.listLimit', type: 'int' },
  { env: 'ZIPTASK_DEFAULTS_TIMELINE_LIMIT', path: 'defaults.timelineLimit', type: 'int' },
  { env: 'ZIPTASK_DEFAULTS_QUEUE_LIMIT', path: 'defaults.queueLimit', type: 'int' },
  { env: 'ZIPTASK_LOG_LEVEL', path: 'logging.level', type: 'string' },
  { env: 'ZIPTASK_AUDIT_LOG', path: 'auditLog', type: 'bool' }
]

const INT_VALUE_PATTERN = /^\d+$/

function parseValue(raw: string, type: EnvType): string | number | boolean | string[] | undefined {
  switch (type) {
    case 'string':
      return raw
    case 'int':
      return INT_VALUE_PATTERN.test(raw) ? parseInt(raw, 10) : undefined
    case 'bool': {
      const value = raw.toLowerCase()
      return value === 'true' ? true : value === 'false' ? false : undefined
    }
    case 'list':
      return raw
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`)
    .join('; ')
}

const SETTINGS_FLAG = '--settings'
const SETTINGS_FLAG_PREFIX = `${SETTINGS_FLAG}=`
const STDIO_FLAG = '--stdio'
const VERSION_FLAG = '--version'
const HELP_FLAG = '--help'

export type CliArgs = {
  stdio: boolean
  version: boolean
  help: boolean
  settingsPath?: string
}

export const CLI_USAGE = `Usage: ziptask [options]

Options:
  --stdio            serve MCP over stdio instead of HTTP
  --settings <path>  read settings.json from <path> (also --settings=<path>)
  --version          print "ziptask <version>" and exit
  --help             print this help and exit`

function missingSettingsPath(value: string | undefined): Error {
  return new Error(`Missing path for --settings${value ? ` (got '${value}')` : ''}`)
}

// Pure argv parsing: no filesystem, env or DB access, so --version and --help stay
// independent of configuration validity.
export function parseCliArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = { stdio: false, version: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === STDIO_FLAG) {
      parsed.stdio = true
      continue
    }
    if (arg === VERSION_FLAG) {
      parsed.version = true
      continue
    }
    if (arg === HELP_FLAG) {
      parsed.help = true
      continue
    }
    let value: string | undefined
    if (arg === SETTINGS_FLAG) {
      value = argv[i + 1]
      i++
    } else if (arg.startsWith(SETTINGS_FLAG_PREFIX)) {
      value = arg.slice(SETTINGS_FLAG_PREFIX.length)
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg} (try --help)`)
    } else {
      continue
    }
    if (!value || value.startsWith('-')) throw missingSettingsPath(value)
    parsed.settingsPath = value
  }
  return parsed
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// Prototype-pollution guard: a settings/env path may never reach the object prototype.
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key)
}

// Loopback hosts are the only safe bind targets: the HTTP surface has no authentication by
// design, so binding anywhere else is an explicit operator choice that must be acknowledged.
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  )
}

const SCHEME_WILDCARD = /^([a-z][a-z0-9+.-]*):\/\/\*$/
const ENTRY_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//
const ENTRY_PATH = /[/?#]/

// An entry is unusable when its raw form cannot become an allowlist hostname: a host entry
// carrying a scheme or path is reduced by URL parsing to a fragment of itself (e.g.
// 'http://example.com' becomes 'http'), and a value that does not parse as an origin is kept
// verbatim today yet a request can never match it. Both are dropped and reported instead.
function isUnusableHostEntry(entry: string): boolean {
  const value = entry.trim().toLowerCase()
  if (value === '' || value === '*') return false
  if (ENTRY_SCHEME.test(value) || ENTRY_PATH.test(value)) return true
  try {
    return new URL(`http://${value}`).hostname === ''
  } catch {
    return true
  }
}

function isUnusableOriginEntry(entry: string): boolean {
  const value = entry.trim().toLowerCase()
  if (value === '' || value === '*' || SCHEME_WILDCARD.test(value)) return false
  try {
    const path = new URL(value.includes('://') ? value : `http://${value}`).pathname
    return path !== '' && path !== '/'
  } catch {
    return true
  }
}

function normalizeHostEntry(entry: string): string | null {
  const value = entry.trim().toLowerCase()
  if (value === '' || value === '*' || isUnusableHostEntry(entry)) return null
  return new URL(`http://${value}`).hostname
}

function normalizeOriginEntry(entry: string): string | null {
  const value = entry.trim().toLowerCase()
  if (value === '' || value === '*') return null
  const wildcard = SCHEME_WILDCARD.exec(value)
  if (wildcard) {
    return wildcard[1] === 'http' || wildcard[1] === 'https' ? null : value
  }
  if (isUnusableOriginEntry(entry)) return null
  const hostname = new URL(value.includes('://') ? value : `http://${value}`).hostname
  return hostname === '' ? null : hostname
}

function normalizeEntries(
  entries: string[],
  normalize: (entry: string) => string | null
): string[] {
  const normalized: string[] = []
  for (const entry of entries) {
    const value = normalize(entry)
    if (value !== null && !normalized.includes(value)) normalized.push(value)
  }
  return normalized
}

export function normalizeAllowedHosts(entries: string[]): string[] {
  return normalizeEntries(entries, normalizeHostEntry)
}

export function normalizeAllowedOrigins(entries: string[]): string[] {
  return normalizeEntries(entries, normalizeOriginEntry)
}

export function resolveAllowedHosts(configured: string[]): string[] {
  return normalizeEntries([...localhostAllowedHostnames(), ...configured], normalizeHostEntry)
}

export function resolveAllowedOrigins(configured: string[]): string[] {
  return normalizeEntries([...localhostAllowedOrigins(), ...configured], normalizeOriginEntry)
}

function warnUnusableEntries(
  raw: unknown,
  key: string,
  isUnusable: (entry: string) => boolean,
  warn?: (message: string, fields: Record<string, unknown>) => void
): void {
  if (!warn || !Array.isArray(raw)) return
  for (const entry of raw) {
    if (typeof entry === 'string' && isUnusable(entry)) {
      warn(`ignoring unusable ${key} entry`, { value: entry })
    }
  }
}

// A non-loopback bind is refused until the operator either lists the client-facing hostnames or
// explicitly acknowledges that the bind does not widen the loopback-only allowlist.
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '0:0:0:0:0:0:0:0'])

export const BIND_REFUSAL_PREFIX = 'refusing to bind non-loopback host'

function isWildcardHost(host: string): boolean {
  return WILDCARD_HOSTS.has(host.trim().toLowerCase())
}

export function nonLoopbackBindRefusal(
  host: string,
  allowedHosts: string[],
  allowNonLoopbackBind: boolean
): string | null {
  if (isLoopbackHost(host) || allowNonLoopbackBind) return null
  if (normalizeAllowedHosts(allowedHosts).length > 0) return null
  const hint = isWildcardHost(host)
    ? 'list the client-facing hostnames in http.allowedHosts instead of the wildcard address itself'
    : `set http.allowedHosts (e.g. ["${host}"])`
  return (
    `${BIND_REFUSAL_PREFIX} '${host}': ${hint} or http.allowNonLoopbackBind: true ` +
    '(env ZIPTASK_HTTP_ALLOWED_HOSTS / ZIPTASK_HTTP_ALLOW_NON_LOOPBACK_BIND)'
  )
}

export function setNested(obj: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.')
  if (keys.length === 0 || keys.some((k) => k.length === 0) || keys.some(isDangerousKey)) {
    return
  }
  let current: Record<string, unknown> = obj
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]
    if (!Object.hasOwn(current, key)) {
      current[key] = Object.create(null) as Record<string, unknown>
    } else {
      const existing = current[key]
      if (!isPlainObject(existing)) {
        current[key] = Object.create(null) as Record<string, unknown>
      }
    }
    const next = current[key]
    current = next as Record<string, unknown>
  }
  const last = keys[keys.length - 1]
  if (last.length === 0 || isDangerousKey(last)) return
  current[last] = value
}

function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(target)) {
    if (isDangerousKey(key)) continue
    const t = target[key]
    result[key] = isPlainObject(t) ? deepMerge(t, {}) : t
  }
  for (const key of Object.keys(source)) {
    if (isDangerousKey(key)) continue
    const s = source[key]
    const t = result[key]
    result[key] = isPlainObject(s) && isPlainObject(t) ? deepMerge(t, s) : s
  }
  return result
}

export function loadSettings(opts?: {
  path?: string
  env?: NodeJS.ProcessEnv
  argv?: string[]
  warn?: (message: string, fields: LogFields) => void
}): Settings {
  const env = opts?.env ?? process.env
  const argv = opts?.argv ?? process.argv

  const cli = parseCliArgs(argv)

  let settingsPath: string | null = null
  if (opts?.path) {
    settingsPath = opts.path
  } else if (cli.settingsPath) {
    settingsPath = resolve(cli.settingsPath)
  } else if (env.ZIPTASK_SETTINGS) {
    settingsPath = resolve(env.ZIPTASK_SETTINGS)
  }

  let fileOverrides: Partial<Settings> | null = null
  if (settingsPath) {
    try {
      const raw = readFileSync(settingsPath, 'utf-8')
      const parsed = JSON.parse(raw)
      const result = SettingsSchema.safeParse(parsed)
      if (!result.success) {
        throw new Error(`Invalid settings.json: ${result.error.message}`)
      }
      fileOverrides = result.data as Partial<Settings>
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw new Error(`Invalid JSON in settings file ${settingsPath}: ${err.message}`)
      }
      throw err
    }
  }

  const merged = deepMerge(
    DEFAULTS as unknown as Record<string, unknown>,
    fileOverrides ? (fileOverrides as unknown as Record<string, unknown>) : {}
  )

  for (const { env: envName, path, type } of ENV_MAPPINGS) {
    const raw = env[envName]
    if (raw === undefined) continue
    const value = parseValue(raw, type)
    if (value === undefined) {
      opts?.warn?.(`ignoring invalid ${envName} value`, { value: raw })
      continue
    }
    setNested(merged, path, value)
  }

  const validated = CompleteSettingsSchema.safeParse(merged)
  if (!validated.success) {
    throw new Error(`Invalid configuration after env overrides: ${formatIssues(validated.error)}`)
  }

  const http = (merged as Record<string, unknown>).http
  if (isPlainObject(http)) {
    warnUnusableEntries(http.allowedHosts, 'http.allowedHosts', isUnusableHostEntry, opts?.warn)
    warnUnusableEntries(
      http.allowedOrigins,
      'http.allowedOrigins',
      isUnusableOriginEntry,
      opts?.warn
    )
  }

  return validated.data
}

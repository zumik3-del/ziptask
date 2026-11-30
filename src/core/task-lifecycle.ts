import { createHash } from 'node:crypto'
import type { Task, TaskStatus, TaskPriority, CreatedTaskStatus, Clock } from './tasks'
import {
  TERMINAL_STATUSES,
  CLAIMABLE_STATUSES,
  STATUS,
  clockNowIso,
  clockNowMs,
  createdStatus,
  sanitizePipe,
  statusWrite,
  MAX_LEASE_TTL_MIN,
  LEASE_TTL_TOO_LARGE_MESSAGE,
  normalizePriority,
  PRIORITY_INVALID_MESSAGE,
  codePointLength
} from './tasks'
import type {
  LifecycleStore,
  ProjectRow,
  SvcResult,
  SvcError,
  UpdateStatusData,
  UpdateTaskData,
  UpdateTaskPatch
} from './types'
import { createsCycleBatched, collapseDeps } from './deps'
import { readyCandidates } from './candidates'
import { ok, fail } from './result'
import { LeaseReaper } from './reaper'
import {
  createTaskGuard,
  updateStatusGuard,
  updateTaskGuard,
  editableWindowError,
  claimEligibilityError,
  epicNotClaimableError,
  epicTargetChangedError,
  epicPromotionRaceError,
  epicChildrenOpenError
} from './guards'
import { agentError, textError, reporterOrDefault } from './validation'
import { MINUTE_MS } from '../defaults'
import type { ProjectService } from './project-service'
import type { ResolvedOptions } from './service'

// A lost compare-and-swap on auto-pick is a concurrency race, not the caller's mistake: the claim
// walks this many ready candidates before reporting CONFLICT. A single named task is never retried.
const AUTO_CLAIM_RETRY_LIMIT = 3

export type CreateTaskArgs = {
  title: string
  description?: string
  priority?: unknown
  assignee?: string
  depends_on?: number[]
  reporter?: string
  epic?: boolean
  epic_id?: number
  project?: string
}

export type ClaimTaskArgs = {
  agent: string
  taskId?: number
  leaseTtlMin?: number
  project?: string
}

export type UpdateStatusArgs = {
  id: number
  agent: string
  status: TaskStatus
  version?: number
  comment?: string
  renew?: boolean
  reset_attempts?: boolean
}

export type UpdateTaskArgs = {
  id: number
  agent: string
  version?: number
  title?: string
  description?: string | null
  priority?: unknown
  depends_on?: number[]
  comment?: string
}

export class TaskLifecycleService {
  private readonly opts: ResolvedOptions
  private readonly clock: Clock | null
  private readonly reaper: LeaseReaper
  readonly projects: ProjectService

  constructor(
    private store: LifecycleStore,
    opts: ResolvedOptions,
    projects: ProjectService,
    reaper?: LeaseReaper
  ) {
    this.opts = opts
    this.clock = opts.clock
    this.reaper =
      reaper ?? new LeaseReaper(store, this.opts.reapCooldownSec, this.opts.auditLog, this.clock)
    this.projects = projects
  }

  private _isoFromNow(offsetMs: number): string {
    return new Date(clockNowMs(this.clock) + offsetMs).toISOString()
  }

  private _audit(
    taskId: number,
    agent: string,
    action: string,
    oldValue?: string,
    newValue?: string
  ): void {
    if (this.opts.auditLog) this.store.auditAppend(taskId, agent, action, oldValue, newValue)
  }

  private _leaseUntil(ttlMin: number = this.opts.leaseTtlMin): string {
    return this._isoFromNow(ttlMin * MINUTE_MS)
  }

  private _depsOfMany(ids: number[]): Map<number, string | null> {
    const batch = this.store.batchTasks(ids)
    const deps = new Map<number, string | null>()
    for (const id of ids) deps.set(id, batch.get(id)?.depends_on ?? null)
    return deps
  }

  private _createTaskGuard(args: CreateTaskArgs, project: ProjectRow): SvcError | null {
    return createTaskGuard(
      {
        ...args,
        defaultReporter: this.opts.defaultReporter,
        project: project.slug,
        projectArchived: project.archived_at !== null
      },
      this.store
    )
  }

  createTask(args: CreateTaskArgs): SvcResult<{ id: number; status: CreatedTaskStatus }> {
    const project = this.projects.resolve(args.project)
    if (!project.ok) return fail(project.error)
    const dependsOn = Array.isArray(args.depends_on)
      ? collapseDeps(args.depends_on)
      : args.depends_on
    const guard = this._createTaskGuard({ ...args, depends_on: dependsOn }, project.data)
    if (guard) return fail(guard)
    const priority = normalizePriority(
      args.priority === undefined ? this.opts.defaultPriority : args.priority
    )
    if (priority === null) return fail({ code: 'INVALID', message: PRIORITY_INVALID_MESSAGE })
    const deps = dependsOn ?? []
    const reporter = reporterOrDefault(args.reporter, this.opts.defaultReporter)
    const now = clockNowIso(this.clock)
    const epicId = args.epic_id ?? null
    const isEpic = args.epic === true
    return this.store.transaction((): SvcResult<{ id: number; status: CreatedTaskStatus }> => {
      const created = this.store.insertTask({
        title: args.title,
        description: args.description ?? null,
        status: createdStatus(isEpic),
        priority,
        reporter,
        depends_on: JSON.stringify(deps),
        now,
        maxAttempts: this.opts.maxAttempts,
        epicId: epicId ?? undefined,
        isEpic,
        projectId: project.data.id
      })
      const id = created.id
      if (createsCycleBatched((depIds) => this._depsOfMany(depIds), id, deps)) {
        return fail('CYCLE', 'dependency graph contains a cycle')
      }
      this._audit(id, reporter, 'create', undefined, created.status)

      if (epicId !== null) {
        const target = this.store.getTaskRow(epicId)
        const changed = epicTargetChangedError(target, epicId, project.data.slug)
        if (changed) return fail(changed)
        const promoted = this.store.promoteEpic(epicId, now)
        const stillEpic = promoted === 1 || this.store.getTaskRow(epicId)?.is_epic === true
        if (!stillEpic) return fail(epicPromotionRaceError(epicId))
        this._audit(
          epicId,
          reporter,
          'subtask_add',
          undefined,
          `#${id} ${sanitizePipe(args.title)}`
        )
      }

      return ok({ id, status: created.status })
    })
  }

  claimTask(
    args: ClaimTaskArgs
  ): SvcResult<{ id: number; leaseTtlMin: number; task: Readonly<Task> }> {
    const agentErr = agentError(args.agent)
    if (agentErr) return fail(agentErr)
    const leaseTtlMin = args.leaseTtlMin ?? this.opts.leaseTtlMin
    if (leaseTtlMin > MAX_LEASE_TTL_MIN) return fail('INVALID', LEASE_TTL_TOO_LARGE_MESSAGE)
    if (args.taskId !== undefined) {
      this.reaper.reap()
      const task = this.store.getTaskRow(args.taskId)
      if (!task) return fail('NOT_FOUND')
      const epicErr = epicNotClaimableError(task)
      if (epicErr) return fail(epicErr)
      if (!CLAIMABLE_STATUSES.includes(task.status))
        return fail('CONFLICT', `status=${task.status}`)
      const claimErr = claimEligibilityError(task, this.store)
      if (claimErr) return fail(claimErr)
      return this._claimCandidates([task], args.agent, leaseTtlMin)
    }

    const project = this.projects.resolve(args.project)
    if (!project.ok) return fail(project.error)
    this.reaper.reap()
    const candidates = readyCandidates(
      this.store,
      AUTO_CLAIM_RETRY_LIMIT,
      this.opts.autoClaimCeiling,
      project.data.id
    )
    if (candidates.length === 0) return fail('EMPTY', 'no claimable tasks')
    return this._claimCandidates(candidates, args.agent, leaseTtlMin)
  }

  private _claimCandidates(
    candidates: Task[],
    agent: string,
    leaseTtlMin: number
  ): SvcResult<{ id: number; leaseTtlMin: number; task: Readonly<Task> }> {
    const now = clockNowIso(this.clock)
    const leaseUntil = this._leaseUntil(leaseTtlMin)
    return this.store.transaction(
      (): SvcResult<{ id: number; leaseTtlMin: number; task: Readonly<Task> }> => {
        for (const candidate of candidates) {
          const changes = this.store.markClaimed(
            candidate.id,
            candidate.version,
            agent,
            leaseUntil,
            now
          )
          if (changes !== 1) continue
          const updated = this.store.getTaskRow(candidate.id)
          if (!updated) return fail('CONFLICT', 'version mismatch')
          this._audit(candidate.id, agent, 'claim', candidate.status, 'in_progress')
          return ok({ id: candidate.id, leaseTtlMin, task: updated })
        }
        return fail('CONFLICT', 'version mismatch')
      }
    )
  }

  updateStatus(args: UpdateStatusArgs): SvcResult<UpdateStatusData> {
    const agentErr = agentError(args.agent)
    if (agentErr) return fail(agentErr)
    if (args.comment !== undefined) {
      const commentErr = textError(args.comment, 'comment')
      if (commentErr) return fail(commentErr)
    }
    const refund = args.reset_attempts === true
    if (refund && !args.comment?.trim()) return fail('INVALID', 'reset_attempts requires a comment')
    this.reaper.reap()
    const task = this.store.getTaskRow(args.id)
    if (!task) return fail('NOT_FOUND')
    const guard = updateStatusGuard(args, task, refund, this.store)
    if (guard) return fail(guard)
    return this._applyTransition(args, task, refund)
  }

  private _digestDescription(value: string | null): string {
    const DIGEST_PREFIX_LENGTH = 16
    const hash = createHash('sha256')
      .update(value ?? '', 'utf8')
      .digest('hex')
      .slice(0, DIGEST_PREFIX_LENGTH)
    return `sha256:${hash}:${codePointLength(value ?? '')}`
  }

  updateTask(args: UpdateTaskArgs): SvcResult<UpdateTaskData> {
    const agentErr = agentError(args.agent)
    if (agentErr) return fail(agentErr)
    if (args.comment !== undefined) {
      const commentErr = textError(args.comment, 'comment')
      if (commentErr) return fail(commentErr)
    }
    const task = this.store.getTaskRow(args.id)
    if (!task) return fail('NOT_FOUND')
    const dependsOn = Array.isArray(args.depends_on)
      ? collapseDeps(args.depends_on)
      : args.depends_on
    const guard = updateTaskGuard({ ...args, depends_on: dependsOn }, task, this.store)
    if (guard) return fail(guard)

    const changed: ('title' | 'description' | 'priority' | 'depends_on')[] = []
    const patch: UpdateTaskPatch = {}
    let newPriority: TaskPriority | undefined
    if (args.title !== undefined && args.title !== task.title) {
      changed.push('title')
      patch.title = args.title
    }
    if (args.description !== undefined && args.description !== task.description) {
      changed.push('description')
      patch.description = args.description
    }
    if (args.priority !== undefined) {
      const np = normalizePriority(args.priority)
      if (np !== null && np !== task.priority) {
        changed.push('priority')
        patch.priority = np
        newPriority = np
      }
    }
    if (dependsOn !== undefined) {
      const newDeps = JSON.stringify(dependsOn)
      if (newDeps !== task.depends_on) {
        changed.push('depends_on')
        patch.dependsOn = newDeps
      }
    }
    const order = ['title', 'description', 'priority', 'depends_on']
    changed.sort((a, b) => order.indexOf(a) - order.indexOf(b))

    if (changed.length === 0) {
      return ok({ id: args.id, version: task.version, changed: [] })
    }

    const now = clockNowIso(this.clock)
    return this.store.transaction((): SvcResult<UpdateTaskData> => {
      if (changed.includes('depends_on') && dependsOn !== undefined) {
        if (createsCycleBatched((depIds) => this._depsOfMany(depIds), args.id, dependsOn)) {
          return fail('CYCLE', 'dependency graph contains a cycle')
        }
      }
      const expectedVersion = args.version ?? task.version
      const changes = this.store.updateTaskFields(args.id, expectedVersion, patch, now)
      if (changes !== 1) {
        const updated = this.store.getTaskRow(args.id)
        if (!updated || editableWindowError(updated)) {
          return fail('CONFLICT', `task #${args.id} changed state during the update`)
        }
        return fail('CONFLICT', 'concurrent modification')
      }
      const updated = this.store.getTaskRow(args.id)
      if (!updated) return fail('CONFLICT', 'concurrent modification')
      for (const field of changed) {
        if (field === 'title') {
          this._audit(args.id, args.agent, 'update_task:title', task.title, args.title)
        } else if (field === 'priority') {
          this._audit(args.id, args.agent, 'update_task:priority', task.priority, newPriority)
        } else if (field === 'depends_on') {
          this._audit(
            args.id,
            args.agent,
            'update_task:depends_on',
            task.depends_on,
            JSON.stringify(dependsOn)
          )
        } else if (field === 'description') {
          this._audit(
            args.id,
            args.agent,
            'update_task:description',
            this._digestDescription(task.description),
            this._digestDescription(args.description ?? null)
          )
        }
      }
      if (args.comment) {
        this.store.insertComment(args.id, args.agent, args.comment, 'comment')
      }
      return ok({ id: args.id, version: updated.version, changed })
    })
  }

  private _applyTransition(
    args: UpdateStatusArgs,
    task: Task,
    refund: boolean
  ): SvcResult<UpdateStatusData> {
    const renewal =
      task.status === 'in_progress' && args.status === 'in_progress' && args.renew === true
    const now = clockNowIso(this.clock)
    const write = statusWrite(
      args.status === STATUS.in_progress
        ? {
            status: STATUS.in_progress,
            lease: { holder: args.agent, expiresAt: this._leaseUntil() },
            resetAttempts: refund
          }
        : { status: args.status, resetAttempts: refund },
      now
    )
    const subtaskMirror =
      args.status === 'done' ? 'subtask_done' : args.status === 'failed' ? 'subtask_failed' : null

    return this.store.transaction((): SvcResult<UpdateStatusData> => {
      const expectedVersion = args.version ?? task.version
      // Re-checked inside the IMMEDIATE transaction: a concurrent create_task may attach a child
      // after the up-front guard's count and before this write, and the child insert commits on its
      // own connection. The re-check runs before any write, so a refusal leaves status, version and
      // audit untouched.
      if (task.is_epic && TERMINAL_STATUSES.includes(args.status)) {
        const open = this.store.nonTerminalChildCount(args.id)
        if (open > 0) return fail(epicChildrenOpenError(open))
      }
      const changes = this.store.transitionStatus(args.id, expectedVersion, write, now)
      if (changes !== 1) return fail('CONFLICT', 'concurrent modification')
      const updated = this.store.getTaskRow(args.id)
      if (!updated) return fail('CONFLICT', 'concurrent modification')
      if (renewal) {
        this._audit(
          args.id,
          args.agent,
          'lease_renewed',
          task.lease_expires_at ?? undefined,
          updated.lease_expires_at ?? undefined
        )
      } else {
        this._audit(args.id, args.agent, 'update_status', task.status, args.status)
      }
      if (refund) this._audit(args.id, args.agent, 'attempts_reset', String(task.attempts), '0')
      if (args.comment) {
        const type: 'comment' | 'resolution' = TERMINAL_STATUSES.includes(args.status)
          ? 'resolution'
          : 'comment'
        this.store.insertComment(args.id, args.agent, args.comment, type)
      }

      if (task.epic_id !== null && subtaskMirror !== null) {
        this._audit(
          task.epic_id,
          args.agent,
          subtaskMirror,
          undefined,
          `#${task.id} ${sanitizePipe(task.title)}`
        )
      }

      return ok({
        id: args.id,
        status: args.status,
        version: updated.version,
        ...(refund ? { attempts: updated.attempts } : {})
      })
    })
  }

  reapExpiredLeases(): void {
    this.reaper.reap()
  }
}

import { CANDIDATES_PAGE_SIZE } from '../defaults'
import type { Task } from './tasks'
import type { CandidateStore } from './types'
import { parseDeps, depsSatisfied } from './deps'

export function readyCandidates(
  store: CandidateStore,
  limit: number,
  ceiling: number,
  projectId: number
): Task[] {
  const ready: Task[] = []
  if (limit <= 0) return ready
  const depCache = new Map<number, number[]>()
  const yielded = new Set<number>()
  let offset = 0
  while (ready.length < limit && offset < ceiling) {
    const page = store.queuedCandidates(CANDIDATES_PAGE_SIZE, projectId, offset)
    if (page.length === 0) break
    const allDeps = new Set<number>()
    for (const row of page) {
      let deps = depCache.get(row.id)
      if (deps === undefined) {
        deps = parseDeps(row.depends_on)
        depCache.set(row.id, deps)
      }
      for (const dep of deps) allDeps.add(dep)
    }
    const depStatuses = store.statusesOf(Array.from(allDeps))
    const matched: number[] = []
    for (const row of page) {
      if (yielded.has(row.id)) continue
      if (depsSatisfied(depStatuses, depCache.get(row.id)!)) matched.push(row.id)
    }
    if (matched.length > 0) {
      const hydrated = store.batchTasks(matched)
      for (const id of matched) {
        if (ready.length >= limit) break
        const task = hydrated.get(id)
        // Only a hydrated row spends the budget: a concurrent delete must not shrink the page.
        if (!task) continue
        ready.push(task)
        yielded.add(id)
      }
    }
    offset += CANDIDATES_PAGE_SIZE
  }
  return ready
}

import type { TaskStatus } from './tasks'
import { TERMINAL_STATUSES } from './tasks'

export function parseDeps(raw: string): number[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (Array.isArray(parsed)) return parsed.filter((x): x is number => typeof x === 'number')
  return []
}

export function collapseDeps(deps: number[]): number[] {
  return [...new Set(deps)]
}

export function createsCycle(
  depsOf: (id: number) => string | null,
  taskId: number,
  dependsOn: number[]
): boolean {
  return createsCycleBatched((ids) => new Map(ids.map((id) => [id, depsOf(id)])), taskId, dependsOn)
}

export function createsCycleBatched(
  depsOfMany: (ids: number[]) => Map<number, string | null>,
  taskId: number,
  dependsOn: number[]
): boolean {
  if (dependsOn.length === 0) return false
  const visited = new Set<number>()
  let frontier = [...new Set(dependsOn)]

  while (frontier.length > 0) {
    const level: number[] = []
    for (const id of frontier) {
      if (id === taskId) return true
      if (visited.has(id)) continue
      visited.add(id)
      level.push(id)
    }
    if (level.length === 0) return false
    const raw = depsOfMany(level)
    const next: number[] = []
    for (const id of level) {
      for (const dep of parseDeps(raw.get(id) ?? '')) {
        if (!visited.has(dep)) next.push(dep)
      }
    }
    frontier = next
  }
  return false
}

export function blockingDeps(statuses: Map<number, TaskStatus>, dependsOn: number[]): number[] {
  return dependsOn.filter((depId) => {
    const status = statuses.get(depId)
    return status === undefined || !TERMINAL_STATUSES.includes(status)
  })
}

export function depsSatisfied(statuses: Map<number, TaskStatus>, dependsOn: number[]): boolean {
  return blockingDeps(statuses, dependsOn).length === 0
}

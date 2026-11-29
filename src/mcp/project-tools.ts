import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod/v4'
import type { TaskService } from '../core/service'
import { sanitizePipe, pipeJoin } from '../core/tasks'
import { PROJECT_SLUG_PATTERN } from '../core/project-slug'
import {
  type ToolResult,
  toToolResult,
  rejectUnknownArgs,
  registerTool,
  textResult,
  DESTRUCTIVE_ANNOTATIONS,
  MUTATING_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS
} from './common'

const CREATE_PROJECT_SHAPE = {
  slug: z
    .string()
    .optional()
    .describe(`lowercase ${PROJECT_SLUG_PATTERN.source}; defaults to the normalized folder name`),
  folder_path: z
    .string()
    .describe(
      'absolute path of the project folder on the host that creates the row (an annotation; normalized, never checked for existence, never resolved against the server cwd). A relative path is refused: INVALID: folder_path must be an absolute path'
    )
}

const LIST_PROJECTS_SHAPE = {}

const UPDATE_PROJECT_SHAPE = {
  project: z.string().describe('slug of the project to update'),
  folder_path: z
    .string()
    .optional()
    .describe(
      'absolute path; a relative one is refused: INVALID: folder_path must be an absolute path'
    ),
  archived: z
    .boolean()
    .optional()
    .describe('true stamps archived_at (create_task refuses); false clears it and is idempotent')
}

const DELETE_PROJECT_SHAPE = {
  project: z.string().describe('slug of the project to delete')
}

export function handleCreateProject(
  svc: TaskService,
  args: z.infer<z.ZodObject<typeof CREATE_PROJECT_SHAPE>>
): ToolResult {
  const unknown = rejectUnknownArgs('create_project', CREATE_PROJECT_SHAPE, args)
  if (unknown) return unknown
  return toToolResult(svc.projects.create(args))
}

export function handleListProjects(
  svc: TaskService,
  args: z.infer<z.ZodObject<typeof LIST_PROJECTS_SHAPE>>
): ToolResult {
  const unknown = rejectUnknownArgs('list_projects', LIST_PROJECTS_SHAPE, args)
  if (unknown) return unknown
  const lines = svc.projects
    .list()
    .map((p) => pipeJoin(p.slug, sanitizePipe(p.folder_path), p.open))
  return textResult(lines.join('\n'))
}

export function handleUpdateProject(
  svc: TaskService,
  args: z.infer<z.ZodObject<typeof UPDATE_PROJECT_SHAPE>>
): ToolResult {
  const unknown = rejectUnknownArgs('update_project', UPDATE_PROJECT_SHAPE, args)
  if (unknown) return unknown
  return toToolResult(svc.projects.update(args))
}

export function handleDeleteProject(
  svc: TaskService,
  args: z.infer<z.ZodObject<typeof DELETE_PROJECT_SHAPE>>
): ToolResult {
  const unknown = rejectUnknownArgs('delete_project', DELETE_PROJECT_SHAPE, args)
  if (unknown) return unknown
  return toToolResult(svc.projects.delete(args.project))
}

export function registerProjectTools(server: McpServer, svc: TaskService): void {
  registerTool(server, svc, {
    name: 'create_project',
    annotations: MUTATING_ANNOTATIONS,
    description: `Create a project; slug? derives from the folder name and must match ${PROJECT_SLUG_PATTERN.source} ("legacy" is reserved). Output {slug}`,
    shape: CREATE_PROJECT_SHAPE,
    run: handleCreateProject
  })

  registerTool(server, svc, {
    name: 'list_projects',
    annotations: READ_ONLY_ANNOTATIONS,
    description:
      'List projects — the registry, not their tasks — as pipe slug|folder|open (open = non-terminal tasks) ordered by slug; archived look identical (no archive flag). Use list_tasks or list_queue for tasks.',
    shape: LIST_PROJECTS_SHAPE,
    run: handleListProjects
  })

  registerTool(server, svc, {
    name: 'update_project',
    annotations: MUTATING_ANNOTATIONS,
    description:
      'Update a project by slug (folder_path?, archived?). archived:false is idempotent; INVALID: nothing to update only when no optional argument is given. Output {slug}',
    shape: UPDATE_PROJECT_SHAPE,
    run: handleUpdateProject
  })

  registerTool(server, svc, {
    name: 'delete_project',
    annotations: DESTRUCTIVE_ANNOTATIONS,
    description:
      'Delete a project that has no tasks; a project with tasks refuses with CONFLICT (archive it instead). Output {deleted:<slug>}',
    shape: DELETE_PROJECT_SHAPE,
    run: handleDeleteProject
  })
}

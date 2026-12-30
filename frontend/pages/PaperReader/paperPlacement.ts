import type { PaperFolder, PaperMove, PaperMoveResult } from '../../services/api/types'
import type { PaperSortMode } from '../../lib/paperReaderLibrary'

export interface PaperPlacement {
  taskId: string
  folderId: string | null
  courseId: string | null
  placementVersion: number
}

/** The placement and manual order the library works from while a move is pending. */
export interface PaperMoveState {
  /** Task ids of every paper on the server, in the saved manual order. */
  ids: string[]
  sortMode: PaperSortMode
  /** Every folder id in order, including folders hidden by the current course filter. */
  folderOrder: string[]
  folderById: Map<string, string | null>
  courseById: Map<string, string | null>
  versionById: Map<string, number>
}

export interface PlacementDocument {
  taskId: string
  folderId: string | null
  courseId: string | null
  placementVersion: number
}

export type PaperMoveIntent =
  | {
      kind: 'folder'
      ids: string[]
      folderId: string | null
      /** Course of a folder created just now, before the folder list has caught up. */
      folderCourse?: string | null
      batch: boolean
    }
  | { kind: 'course'; ids: string[]; courseId: string | null; batch: boolean }
  | {
      kind: 'items'
      ids: string[]
      folderId: string | null
      /** Task ids in the new global manual order. */
      orderTaskIds: string[]
      from: PaperSortMode
      target: { id: string; placement: 'before' | 'after' }
      batch: boolean
    }

export interface MoveOutcome {
  actual: PaperMoveState
  failedTaskIds: string[]
  conflictTaskIds: string[]
  otherTaskIds: string[]
  writtenTaskIds: string[]
  savedVersions: Map<string, number>
}

export function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

export function snapshotPlacementState(
  documents: readonly PlacementDocument[],
  folders: readonly PaperFolder[],
  sortMode: PaperSortMode,
): PaperMoveState {
  const known = new Set(folders.map((folder) => folder.id))
  const folderById = new Map<string, string | null>()
  const courseById = new Map<string, string | null>()
  const versionById = new Map<string, number>()
  for (const document of documents) {
    folderById.set(
      document.taskId,
      document.folderId && known.has(document.folderId) ? document.folderId : null,
    )
    courseById.set(document.taskId, document.courseId ?? null)
    versionById.set(document.taskId, document.placementVersion ?? 0)
  }
  return {
    ids: documents.map((document) => document.taskId),
    sortMode,
    folderOrder: folders.map((folder) => folder.id),
    folderById,
    courseById,
    versionById,
  }
}

export function applyIntentToState(
  previous: PaperMoveState,
  intent: PaperMoveIntent,
  taskIds: readonly string[],
  folders: readonly PaperFolder[],
): PaperMoveState {
  const folderById = new Map(previous.folderById)
  const courseById = new Map(previous.courseById)
  const versionById = new Map(previous.versionById)

  if (intent.kind === 'course') {
    for (const taskId of taskIds) {
      folderById.set(taskId, null)
      courseById.set(taskId, intent.courseId)
    }
    return { ...previous, folderById, courseById, versionById }
  }

  const targetFolder = intent.folderId
  const folder = targetFolder ? folders.find((item) => item.id === targetFolder) : undefined
  const courseForFolder =
    intent.kind === 'folder' && intent.folderCourse !== undefined
      ? intent.folderCourse
      : folder
        ? (folder.course_id ?? null)
        : undefined

  for (const taskId of taskIds) {
    folderById.set(taskId, targetFolder)
    if (targetFolder !== null && courseForFolder !== undefined) {
      courseById.set(taskId, courseForFolder)
    }
  }

  if (intent.kind === 'items') {
    return {
      ...previous,
      ids: intent.orderTaskIds,
      sortMode: 'manual',
      folderById,
      courseById,
      versionById,
    }
  }
  return { ...previous, folderById, courseById, versionById }
}

export function refreshPlacementState(
  saved: PaperMoveState,
  rows: readonly PaperPlacement[],
): PaperMoveState {
  const folderById = new Map(saved.folderById)
  const courseById = new Map(saved.courseById)
  const versionById = new Map(saved.versionById)
  for (const row of rows) {
    folderById.set(row.taskId, row.folderId ?? null)
    courseById.set(row.taskId, row.courseId ?? null)
    versionById.set(row.taskId, row.placementVersion ?? 0)
  }
  return {
    ...saved,
    ids: rows.map((row) => row.taskId),
    folderById,
    courseById,
    versionById,
  }
}

export function placementDiffers(
  a: PaperMoveState,
  b: PaperMoveState,
  taskId: string,
): boolean {
  return (
    (a.folderById.get(taskId) ?? null) !== (b.folderById.get(taskId) ?? null) ||
    (a.courseById.get(taskId) ?? null) !== (b.courseById.get(taskId) ?? null)
  )
}

export function buildForwardMoves(
  taskIds: readonly string[],
  saved: PaperMoveState,
  requested: PaperMoveState,
): PaperMove[] {
  return taskIds.map((taskId) => {
    const base_version = saved.versionById.get(taskId) ?? 0
    const folderId = requested.folderById.get(taskId) ?? null
    if (folderId !== null) {
      return { task_id: taskId, base_version, folder_id: folderId }
    }
    const targetCourse = requested.courseById.get(taskId) ?? null
    const currentCourse = saved.courseById.get(taskId) ?? null
    return targetCourse !== currentCourse
      ? { task_id: taskId, base_version, folder_id: null, course_id: targetCourse }
      : { task_id: taskId, base_version, folder_id: null }
  })
}

export function buildUndoMoves(
  taskIds: readonly string[],
  saved: PaperMoveState,
  requested: PaperMoveState,
  lastVersions: ReadonlyMap<string, number>,
  folders: readonly PaperFolder[],
): PaperMove[] {
  const knownFolders = new Set(folders.map((folder) => folder.id))
  return taskIds.map((taskId) => {
    const base_version = lastVersions.get(taskId) ?? saved.versionById.get(taskId) ?? 0
    const folderId = requested.folderById.get(taskId) ?? null
    const courseId = requested.courseById.get(taskId) ?? null
    // A folder that still exists decides the course; a deleted original folder leaves the paper at
    // the top level with the course it had before the move.
    if (folderId !== null && knownFolders.has(folderId)) {
      return { task_id: taskId, base_version, folder_id: folderId }
    }
    return { task_id: taskId, base_version, folder_id: null, course_id: courseId }
  })
}

export function applyMoveResults(
  saved: PaperMoveState,
  moves: readonly PaperMove[],
  results: readonly PaperMoveResult[],
): MoveOutcome {
  const folderById = new Map(saved.folderById)
  const courseById = new Map(saved.courseById)
  const versionById = new Map(saved.versionById)
  const resultByTask = new Map(results.map((result) => [result.task_id, result]))
  const failedTaskIds: string[] = []
  const conflictTaskIds: string[] = []
  const otherTaskIds: string[] = []
  const writtenTaskIds: string[] = []
  const savedVersions = new Map<string, number>()

  for (const move of moves) {
    const result = resultByTask.get(move.task_id)
    if (!result || !result.ok) {
      failedTaskIds.push(move.task_id)
      if (result?.error !== 'conflict') {
        // Only a conflict reports where the paper really is; other failures leave it in place.
        otherTaskIds.push(move.task_id)
      } else {
        conflictTaskIds.push(move.task_id)
        folderById.set(move.task_id, result.folder_id ?? null)
        courseById.set(move.task_id, result.course_id ?? null)
        versionById.set(move.task_id, result.placement_version ?? 0)
      }
      continue
    }
    folderById.set(move.task_id, result.folder_id ?? null)
    courseById.set(move.task_id, result.course_id ?? null)
    versionById.set(move.task_id, result.placement_version ?? 0)
    writtenTaskIds.push(move.task_id)
    savedVersions.set(move.task_id, result.placement_version ?? 0)
  }

  return {
    actual: { ...saved, folderById, courseById, versionById },
    failedTaskIds,
    conflictTaskIds,
    otherTaskIds,
    writtenTaskIds,
    savedVersions,
  }
}

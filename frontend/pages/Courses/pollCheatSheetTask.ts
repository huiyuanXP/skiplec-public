import { pollTask, TaskFailed, type TaskProgress } from '../../lib/pollTask'
import type { TaskStatus } from '../../services/api/types'

interface PollOptions {
  getStatus: (taskId: string, signal?: AbortSignal) => Promise<TaskStatus>
  onProgress: (progress: TaskProgress) => void
  signal: AbortSignal
}

/** Follow a `cheatsheet_generation` task; resolves with the stored sheet's id, rejects as `pollTask` does. */
export async function pollCheatSheetTask(taskId: string, options: PollOptions): Promise<string> {
  const { result } = await pollTask(taskId, { ...options, failureMessage: 'Cheat sheet generation failed' })
  if (!result?.sheet_id) throw new TaskFailed('The cheat sheet task finished without a sheet', 'failed')
  return result.sheet_id
}

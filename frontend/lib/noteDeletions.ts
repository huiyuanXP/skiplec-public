/**
 * Notes the server has confirmed deleted, announced outside React: work that plugins hold for a
 * note ends with it. `useNoteManagement` is the only publisher.
 */
type Listener = (taskIds: readonly string[]) => void

const listeners = new Set<Listener>()

export function subscribeNotesDeleted(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function publishNotesDeleted(taskIds: readonly string[]): void {
  if (!taskIds.length) return
  for (const listener of [...listeners]) listener(taskIds)
}

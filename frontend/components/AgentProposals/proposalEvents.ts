type Listener = () => void
type NoteListener = (taskId: string) => void

const proposalListeners = new Set<Listener>()
const noteListeners = new Set<NoteListener>()

export function subscribeProposalChanges(listener: Listener): () => void {
  proposalListeners.add(listener)
  return () => {
    proposalListeners.delete(listener)
  }
}

export function publishProposalChanged(): void {
  for (const listener of [...proposalListeners]) listener()
}

export function subscribeNoteBodyChanged(listener: NoteListener): () => void {
  noteListeners.add(listener)
  return () => {
    noteListeners.delete(listener)
  }
}

export function publishNoteBodyChanged(taskId: string): void {
  if (!taskId) return
  for (const listener of [...noteListeners]) listener(taskId)
}

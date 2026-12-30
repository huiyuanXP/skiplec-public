/**
 * Owns the lifetime of client-side work for generating notes: one AbortSignal per generating note.
 *
 * - `runDeletion(id, request)`: the user deletes the note. Its polling and flows hold their next step until the
 *   server answers: success cancels them, failure lets them go on from where they were.
 * - `cancel(id)`: the note is gone; polling, every follow-up step and any pending create request for it stop.
 * - `stopAll()`: the page unmounted; polling and flow orchestration stop (the server tasks keep running and
 *   `recoverActiveTasks` resumes them on the next visit). Running note streams are not tied to unmount, and a
 *   create request already on its way is not tied to unmount either.
 */
export class GenerationRegistry {
  private readonly controllers = new Map<string, AbortController>()
  private readonly deletionControllers = new Map<string, AbortController>()
  private readonly deleted = new Set<string>()
  private readonly deletions = new Map<string, Promise<void>>()
  private unmounted = false
  private watched: string | null = null

  /** The generating card on screen, or null when the reader is on something else. */
  watch(id: string | null): void {
    this.watched = id
  }

  isWatched(id: string): boolean {
    return this.watched === id
  }

  /** Signal for polling and orchestration of one generating note; aborts on cancel or unmount. */
  signalFor(id: string): AbortSignal {
    let controller = this.controllers.get(id)
    if (!controller) {
      controller = new AbortController()
      if (this.unmounted || this.deleted.has(id)) controller.abort()
      this.controllers.set(id, controller)
    }
    return controller.signal
  }

  /**
   * Signal that aborts only when the user deletes this note, not on unmount. A create POST waits on it
   * between database-resuming retries, so leaving the page keeps the request alive while deleting the card
   * ends the wait; a request already sent still runs to its result so the flow can clean up the task it created.
   */
  deletionSignalFor(id: string): AbortSignal {
    let controller = this.deletionControllers.get(id)
    if (!controller) {
      controller = new AbortController()
      if (this.deleted.has(id)) controller.abort()
      this.deletionControllers.set(id, controller)
    }
    return controller.signal
  }

  /** The note was deleted or cancelled by the user. */
  cancel(id: string): void {
    this.deleted.add(id)
    this.controllers.get(id)?.abort()
    this.deletionControllers.get(id)?.abort()
  }

  /** Send the deletion of a note. The work of the note is cancelled only once the server confirms it. */
  runDeletion<T>(id: string, request: () => Promise<T>): Promise<T> {
    const clear = () => {
      this.deletions.delete(id)
    }
    const outcome = request().then((result) => {
      this.cancel(id)
      return result
    })
    this.deletions.set(id, outcome.then(clear, clear))
    return outcome
  }

  /**
   * Resolves once no deletion of the note is in flight. Flows wait here after every request, before they read
   * `isDeleted`, `isStopped` or their signal, so an answer that arrives during a deletion is judged by its outcome.
   */
  settled(id: string): Promise<void> {
    return this.deletions.get(id) ?? Promise.resolve()
  }

  /** Run a stream callback now, or in arrival order once the deletion in flight is settled. */
  afterDeletion(id: string, callback: () => void): void {
    const deletion = this.deletions.get(id)
    if (deletion) void deletion.then(callback)
    else callback()
  }

  /** The user deleted or cancelled the note (an unmount does not count). */
  isDeleted(id: string): boolean {
    return this.deleted.has(id)
  }

  /** Polling and orchestration for the note must stop: deleted, cancelled or the page unmounted. */
  isStopped(id: string): boolean {
    return this.unmounted || this.deleted.has(id) || (this.controllers.get(id)?.signal.aborted ?? false)
  }

  /** Stop all polling and orchestration, including notes whose work has not started yet (page unmount). */
  stopAll(): void {
    this.unmounted = true
    for (const controller of this.controllers.values()) controller.abort()
  }

  /** Accept work again after a development-mode remount (effects run, clean up and run again). */
  resume(): void {
    this.unmounted = false
  }
}

/**
 * Show the note a generation just finished to the reader watching its card. A reader who moved on
 * during the generation keeps their own selection.
 */
export function openFinishedNote(
  generatingId: string,
  noteId: string,
  setSelectedNoteId: React.Dispatch<React.SetStateAction<string | null>>,
  deps: {
    generationTasks: GenerationRegistry
    setSelectedGeneratingNoteId: React.Dispatch<React.SetStateAction<string | null>>
  },
): void {
  if (!deps.generationTasks.isWatched(generatingId)) return
  setSelectedNoteId(noteId)
  deps.setSelectedGeneratingNoteId(null)
}

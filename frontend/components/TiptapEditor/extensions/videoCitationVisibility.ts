/** Live switch shared with Tiptap node views so late manifest data enables capsules without recreating the editor. */
export interface VideoCitationVisibility {
  getSnapshot: () => boolean
  subscribe: (listener: () => void) => () => void
  set: (enabled: boolean) => void
}

export function createVideoCitationVisibility(initial: boolean): VideoCitationVisibility {
  let enabled = initial
  const listeners = new Set<() => void>()
  const getSnapshot = () => enabled
  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      if (next === enabled) return
      enabled = next
      for (const listener of listeners) listener()
    },
  }
}

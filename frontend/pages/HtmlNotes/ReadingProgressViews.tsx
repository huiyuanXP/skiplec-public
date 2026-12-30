import { useSyncExternalStore } from 'react'
import { ReadingBar } from '@/components/ui/ReadingBar'
import type { ReadingProgressStore } from './readingProgressStore'

interface ViewProps {
  store: ReadingProgressStore
  taskId: string
}

/** The store holds one note at a time; a view of another note shows nothing yet. */
function useSnapshot({ store, taskId }: ViewProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.get)
  return snapshot.taskId === taskId ? snapshot : { taskId, position: 0, reads: [] as number[] }
}

/**
 * The reading progress of the open note, drawn across the top of the note just under the
 * toolbar. Sits in a zero-height sticky band so the note layout never shifts.
 */
export function ReadingProgressBar(props: ViewProps) {
  const { position } = useSnapshot(props)
  return (
    <div className="pointer-events-none sticky top-0 z-30 h-0">
      <ReadingBar position={position} />
    </div>
  )
}

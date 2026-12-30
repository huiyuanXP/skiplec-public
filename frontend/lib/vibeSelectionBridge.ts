import { useSyncExternalStore } from 'react'
import type { StudyPassage } from '../pages/HtmlNotes/renderedText'

type VibeSelectionHandler = (passage: StudyPassage, taskId: string) => void

let handler: VibeSelectionHandler | null = null
const listeners = new Set<() => void>()

function publish() {
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function registerVibeSelectionHandler(next: VibeSelectionHandler): () => void {
  handler = next
  publish()
  return () => {
    if (handler !== next) return
    handler = null
    publish()
  }
}

export function openVibeSelection(passage: StudyPassage, taskId: string): boolean {
  if (!handler || !passage.text) return false
  handler(passage, taskId)
  return true
}

export function useVibeSelectionAvailable(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => handler !== null,
    () => false,
  )
}

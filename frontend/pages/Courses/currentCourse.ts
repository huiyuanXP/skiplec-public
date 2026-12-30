/**
 * The course the notes workbench is scoped to in this tab. null = the default "Uncategorized"
 * entry. Each tab keeps its own value; localStorage remembers the latest choice so the next
 * visit opens on the same course.
 */

import { useEffect, useState } from 'react'

export const CURRENT_COURSE_STORAGE_KEY = 'skiplec.currentCourseId'

const listeners = new Set<(courseId: string | null) => void>()

export function getCurrentCourseId(): string | null {
  try {
    return localStorage.getItem(CURRENT_COURSE_STORAGE_KEY) || null
  } catch {
    return null
  }
}

export function setCurrentCourseId(courseId: string | null): void {
  try {
    if (courseId) localStorage.setItem(CURRENT_COURSE_STORAGE_KEY, courseId)
    else localStorage.removeItem(CURRENT_COURSE_STORAGE_KEY)
  } catch {
    // Storage is unavailable (private mode): listeners in this tab still update.
  }
  listeners.forEach((listener) => listener(courseId))
}

export function useCurrentCourseId(): string | null {
  const [courseId, setCourseId] = useState<string | null>(getCurrentCourseId)
  useEffect(() => {
    listeners.add(setCourseId)
    return () => {
      listeners.delete(setCourseId)
    }
  }, [])
  return courseId
}

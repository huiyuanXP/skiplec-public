/**
 * Loads the learning-progress reports the Courses pages show: all course cards, one
 * course's lessons, one lesson's chapters and points. A failed load keeps the page
 * usable and exposes the message so the page can show it next to a retry.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, apiService, type CourseCard, type CourseProgress, type NoteProgress } from '../../services/api'
import { captureError } from '../../lib/errors'

export interface ProgressData<T> {
  data: T | null
  loading: boolean
  /** Message of the last failed load, null once a load succeeded. */
  error: string | null
  /** True when the server answered 404: the course or note is gone or is not the user's. */
  notFound: boolean
  reload: () => void
  /** Replace the loaded data after a successful write without reloading the whole page. */
  replace: (next: T) => void
}

function useProgressRequest<T>(load: (() => Promise<T>) | null, context: string): ProgressData<T> {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(load !== null)
  const [error, setError] = useState<string | null>(null)
  const [notFound, setNotFound] = useState(false)
  const loadRef = useRef(load)
  loadRef.current = load
  const requestRef = useRef(0)
  const enabled = load !== null

  const run = useCallback(async () => {
    const current = loadRef.current
    if (!current) return
    const request = ++requestRef.current
    setLoading(true)
    try {
      const next = await current()
      if (request !== requestRef.current) return
      setData(next)
      setError(null)
      setNotFound(false)
    } catch (caught) {
      if (request !== requestRef.current) return
      setData(null)
      setNotFound(caught instanceof ApiError && caught.statusCode === 404)
      setError(captureError(caught, context))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [context])

  // The caller passes a fresh closure per render; a change of the thing it loads is a change of `context`.
  useEffect(() => {
    setData(null)
    setError(null)
    setNotFound(false)
    if (enabled) void run()
    return () => {
      requestRef.current += 1
    }
  }, [enabled, run])

  const replace = useCallback((next: T) => {
    setData(next)
    setError(null)
    setNotFound(false)
  }, [])

  return { data, loading, error, notFound, reload: () => void run(), replace }
}

/** Progress cards of every course, for the course list. */
export function useCourseCards(): ProgressData<CourseCard[]> {
  const load = useCallback(() => apiService.listCourseProgress(), [])
  return useProgressRequest(load, 'progress-courses')
}

/** One course's lessons with their completion. */
export function useCourseProgress(courseId: string | undefined): ProgressData<CourseProgress> {
  const load = useCallback(() => apiService.getCourseProgress(courseId ?? ''), [courseId])
  return useProgressRequest(courseId ? load : null, `progress-course:${courseId}`)
}

/** One lesson's chapters and knowledge points. */
export function useNoteProgress(taskId: string | undefined): ProgressData<NoteProgress> {
  const load = useCallback(() => apiService.getNoteProgress(taskId ?? ''), [taskId])
  return useProgressRequest(taskId ? load : null, `progress-note:${taskId}`)
}

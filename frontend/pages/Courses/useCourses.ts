/**
 * Course list state and mutations for the management page.
 * Mutations throw the request's error so callers can show it where the action happened.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiService, type Course } from '../../services/api'
import { captureError } from '../../lib/errors'

export interface UseCoursesReturn {
  courses: Course[]
  loading: boolean
  /** The course list has loaded successfully at least once. */
  loaded: boolean
  /** Message of the last failed load, null when the list loaded. */
  loadError: string | null
  refresh: () => Promise<void>
  createCourse: (name: string) => Promise<Course>
  renameCourse: (courseId: string, name: string) => Promise<void>
  deleteCourse: (courseId: string) => Promise<void>
  /** Persists the display order; prerequisite edges are not changed. */
  reorderCourses: (courseIds: string[]) => Promise<void>
  setPrerequisites: (courseId: string, prerequisiteIds: string[]) => Promise<void>
}

export function useCourses(): UseCoursesReturn {
  const [courses, setCourses] = useState<Course[]>([])
  const [loading, setLoading] = useState(true)
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const requestRef = useRef(0)

  const refresh = useCallback(async () => {
    const request = ++requestRef.current
    setLoading(true)
    try {
      const list = await apiService.listCourses()
      if (request !== requestRef.current) return
      setCourses(list)
      setLoaded(true)
      setLoadError(null)
    } catch (error) {
      if (request !== requestRef.current) return
      setLoadError(captureError(error, 'courses-fetch'))
    } finally {
      if (request === requestRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const replace = (course: Course) => setCourses((prev) => prev.map((c) => (c.id === course.id ? course : c)))

  const createCourse = useCallback(
    async (name: string) => {
      const nextOrder = courses.reduce((max, c) => Math.max(max, c.sort_order), -1) + 1
      const course = await apiService.createCourse(name, nextOrder)
      setCourses((prev) => [...prev, course])
      return course
    },
    [courses],
  )

  const renameCourse = useCallback(async (courseId: string, name: string) => {
    replace(await apiService.updateCourse(courseId, { name }))
  }, [])

  const deleteCourse = useCallback(async (courseId: string) => {
    await apiService.deleteCourse(courseId)
    // The server removes the course's edges; mirror that locally.
    setCourses((prev) =>
      prev
        .filter((c) => c.id !== courseId)
        .map((c) => ({ ...c, prerequisite_ids: c.prerequisite_ids.filter((id) => id !== courseId) })),
    )
  }, [])

  const reorderCourses = useCallback(async (courseIds: string[]) => {
    setCourses(await apiService.reorderCourses(courseIds))
  }, [])

  const setPrerequisites = useCallback(async (courseId: string, prerequisiteIds: string[]) => {
    replace(await apiService.setCoursePrerequisites(courseId, prerequisiteIds))
  }, [])

  return {
    courses,
    loading,
    loaded,
    loadError,
    refresh,
    createCourse,
    renameCourse,
    deleteCourse,
    reorderCourses,
    setPrerequisites,
  }
}

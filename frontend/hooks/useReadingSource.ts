import { useEffect, useState } from 'react'

export interface SourceFailure {
  cause: unknown
  retry: () => void
}

/** A group shows one cause and retries each failed read independently. */
export function sourceFailure(...sources: (SourceFailure | undefined)[]): SourceFailure | undefined {
  const first = sources.find((source) => source !== undefined)
  if (!first) return
  return { cause: first.cause, retry: () => sources.forEach((source) => source?.retry()) }
}

type Result<T> = { taskId: string } & ({ data: T; failure?: never } | { data?: never; failure: SourceFailure })

/** Keep the current task's last answer during retries so the workbench layout stays stable. */
export function useReadingSource<T>(taskId: string | undefined, read: (id: string) => Promise<T>, refreshKey = 0) {
  const [result, setResult] = useState<Result<T> | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    setResult((previous) => previous?.taskId === taskId ? previous : null)
    if (!taskId) return
    let cancelled = false
    void read(taskId).then(
      (data) => {
        if (!cancelled) setResult({ taskId, data })
      },
      (cause) => {
        if (cancelled) return
        const retry = () => setAttempt(attempt + 1)
        setResult({ taskId, failure: { cause, retry } })
      },
    )
    return () => {
      cancelled = true
    }
  }, [taskId, read, refreshKey, attempt])

  return result?.taskId === taskId ? result : null
}

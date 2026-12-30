import { useSyncExternalStore } from 'react'
import { accountSession } from '@/lib/accountSession'
import { toMessage } from '@/lib/errors'
import { apiService } from '@/services/api'
import type { PointExplanation } from '@/services/api/knowledgeApi'

interface ExplanationRun {
  status: 'idle' | 'running' | 'failed' | 'done'
  explanation?: PointExplanation
  error?: string
}

interface ExplanationInput {
  replaces: string | null
  taskId: string | null
  language: 'en' | 'zh'
}

const idle: ExplanationRun = { status: 'idle' }
const runs = new Map<string, ExplanationRun>()
const listeners = new Set<() => void>()

function publish() {
  for (const listener of [...listeners]) listener()
}

accountSession.subscribe(() => {
  runs.clear()
  publish()
})

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useExplanationRun(pointId: string): ExplanationRun {
  return useSyncExternalStore(subscribe, () => runs.get(pointId) ?? idle)
}

export function clearExplanationRun(pointId: string) {
  if (runs.delete(pointId)) publish()
}

export function startExplanation(
  pointId: string,
  { replaces, taskId, language }: ExplanationInput,
  onDone?: (explanation: PointExplanation) => void,
): void {
  if (runs.get(pointId)?.status === 'running') return
  const run: ExplanationRun = { status: 'running' }
  runs.set(pointId, run)
  publish()

  // Only the request still owned by this account may publish its result.
  void apiService.explainKnowledgePoint(pointId, { replaces, task_id: taskId, language }).then(
    (explanation) => {
      if (runs.get(pointId) !== run) return
      runs.set(pointId, { status: 'done', explanation })
      onDone?.(explanation)
      publish()
    },
    (failure: unknown) => {
      if (runs.get(pointId) !== run) return
      runs.set(pointId, { status: 'failed', error: toMessage(failure) })
      publish()
    },
  )
}

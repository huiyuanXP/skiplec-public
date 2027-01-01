import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useTaskNotifications } from '@/components/NotificationSystem'
import { useTrashUndo } from '@/hooks/useTrashUndo'
import { accountSession } from '@/lib/accountSession'
import { toMessage } from '@/lib/errors'
import { explainError } from '@/lib/providerErrors'
import { apiService } from '@/services/api'
import { ApiError } from '@/services/api/client'
import type { KnowledgePoint, KnowledgePointDetail, PointExplanation } from '@/services/api/knowledgeApi'
import { clearExplanationRun, startExplanation, useExplanationRun } from './explanationRuns'

interface Snapshot {
  detail: KnowledgePointDetail | null
  loadError: string | null
  error: string | null
  busy: boolean
}

const points = new Map<string, ReturnType<typeof createPoint>>()
accountSession.subscribe(() => points.clear())

function createPoint(pointId: string) {
  const listeners = new Set<() => void>()
  let state: Snapshot = { detail: null, loadError: null, error: null, busy: false }
  let request = 0
  function update(patch: Partial<Snapshot>) {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }
  async function reload(): Promise<KnowledgePointDetail | null> {
    const ticket = ++request
    const previous = state.detail?.explanation
    update({ loadError: null })
    try {
      const detail = await apiService.getKnowledgePoint(pointId)
      if (ticket !== request) return null
      // Reset refreshes answer eligibility even if an explanation finished during the read.
      const latest = state.detail?.explanation
      update({
        detail: latest && latest !== previous ? { ...detail, explanation: latest, explanation_unavailable: false } : detail,
      })
      return detail
    } catch (failure) {
      if (ticket !== request) return null
      const loadError = toMessage(failure)
      if (failure instanceof ApiError && failure.statusCode === 404) {
        update({ detail: null, loadError })
      } else {
        update({ loadError })
      }
      return null
    }
  }
  return {
    reload,
    update,
    replace(detail: KnowledgePointDetail | null) {
      request++
      update({ detail, loadError: null })
    },
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function getPoint(pointId: string) {
  let point = points.get(pointId)
  if (!point) {
    point = createPoint(pointId)
    points.set(pointId, point)
  }
  return point
}

interface PointOptions {
  taskId: string | null
  onChanged: () => void
}

export function usePointDetail(pointId: string, { taskId, onChanged }: PointOptions) {
  const { t, i18n } = useTranslation()
  const { notifySuccess, notifyError } = useTaskNotifications()
  const notifyTrash = useTrashUndo(onChanged)
  const account = useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot)
  const point = getPoint(pointId)
  const { detail, loadError, busy, error } = useSyncExternalStore(point.subscribe, point.getSnapshot)
  const run = useExplanationRun(pointId)
  const explaining = run.status === 'running'
  const explanation = detail?.explanation ?? null
  const current = () => points.get(pointId) === point
  const [fresh, setFresh] = useState(false)
  const alive = useRef(true)
  const activePoint = useRef(point)
  activePoint.current = point
  const language: 'en' | 'zh' = (i18n?.resolvedLanguage || i18n?.language || 'en').startsWith('zh') ? 'zh' : 'en'
  const latest = useRef({ taskId, language, saveExplanation })
  latest.current = { taskId, language, saveExplanation }

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => { setFresh(false) }, [pointId, account])

  const reload = useCallback(() => {
    const target = point
    return target.reload().then((loaded) => {
      if (!loaded) return false
      if (alive.current && activePoint.current === target) {
        setFresh(true)
        if (loaded.explaining && !loaded.explanation_unavailable) {
          const { taskId: currentTaskId, language: currentLanguage, saveExplanation: onSaved } = latest.current
          // `replaces` comes from this response so a local write that finished during the read is not charged again.
          startExplanation(
            pointId,
            { replaces: loaded.explanation?.id ?? null, taskId: currentTaskId, language: currentLanguage },
            onSaved,
          )
        }
      }
      return true
    })
  }, [point, pointId])

  useEffect(() => { void reload() }, [reload])

  function saveExplanation(result: PointExplanation) {
    const latest = point.getSnapshot().detail
    if (latest) point.update({ detail: { ...latest, explanation: result, explanation_unavailable: false } })
    onChanged()
  }

  function explain(replaces: string | null) {
    if (!current() || !detail || point.getSnapshot().busy) return
    if (detail.explanation_unavailable) {
      void reload()
      return
    }
    point.update({ error: null })
    startExplanation(pointId, { replaces, taskId, language }, saveExplanation)
  }

  async function write(action: () => Promise<void>): Promise<boolean> {
    if (!current() || point.getSnapshot().busy) return false
    point.update({ busy: true, error: null })
    try {
      await action()
      return current()
    } catch (failure) {
      point.update({ error: toMessage(failure) })
      return false
    } finally {
      point.update({ busy: false })
    }
  }

  async function restoreExplanation() {
    if (!explanation || explaining) return
    await write(async () => {
      const restored = await apiService.restoreKnowledgeExplanation(pointId, explanation.id)
      if (!current()) return
      clearExplanationRun(pointId)
      saveExplanation(restored)
    })
  }

  async function setMastery(action: 'mark_mastered' | 'reset') {
    function applyMastery(updated: KnowledgePoint) {
      const latest = point.getSnapshot().detail
      if (latest) point.replace({ ...latest, ...updated })
      if (action === 'reset') void reload()
      onChanged()
    }

    await write(async () => {
      const { undo, ...updated } = await apiService.setKnowledgeMastery(pointId, action)
      if (!current()) return
      applyMastery(updated)
      notifySuccess(action === 'reset' ? t('Mastery reset') : t('Marked as mastered'), updated.term, true, {
        label: t('Undo'),
        onClick: async () => {
          if (!current()) return
          try {
            const restored = await apiService.undoKnowledgeMastery(pointId, undo)
            if (!current()) return
            applyMastery(restored)
          } catch (failure) {
            if (current()) notifyError(t('Task failed'), explainError(failure, t))
          }
        },
      })
    })
  }

  async function remove() {
    if (!detail) return false
    return write(async () => {
      await apiService.deleteKnowledgePoint(pointId)
      if (!current()) return
      clearExplanationRun(pointId)
      point.replace(null)
      notifyTrash('knowledge_point', pointId, detail.term)
      onChanged()
    })
  }

  return {
    detail, loadError, reload, busy,
    fresh, explainStatus: run.status,
    error: error ?? run.error ?? null,
    explanation, explaining, explain, restoreExplanation, setMastery, remove,
  }
}

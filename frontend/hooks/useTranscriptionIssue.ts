import { useCallback, useEffect, useRef, useState } from 'react'
import { IS_LOCAL_AUTH_MODE } from '../contexts/AuthContext'
import { apiService } from '../services/api'
import type { TranscriptionIssue } from '../services/api'

const DEFAULT_COARSE_SECONDS = 60

export type TranscriptionIssueStatus = 'idle' | 'checking' | 'failed' | 'ready' | 'blocked'

export interface TranscriptionIssueState {
  status: TranscriptionIssueStatus
  issue: TranscriptionIssue | null
  coarse: boolean
  coarseSeconds: number | null
  refresh: () => void
}

export function useTranscriptionIssue(enabled: boolean): TranscriptionIssueState {
  const active = enabled && IS_LOCAL_AUTH_MODE
  const [status, setStatus] = useState<TranscriptionIssueStatus>(active ? 'checking' : 'idle')
  const [issue, setIssue] = useState<TranscriptionIssue | null>(null)
  const [coarse, setCoarse] = useState(false)
  const [coarseSeconds, setCoarseSeconds] = useState<number | null>(null)
  const hasConclusionRef = useRef(false)
  const requestRef = useRef(0)

  const refresh = useCallback(() => {
    if (!active) return
    const request = ++requestRef.current
    if (!hasConclusionRef.current) setStatus('checking')
    void apiService
      .getTranscriptionSettings()
      .then((response) => {
        if (requestRef.current !== request) return
        hasConclusionRef.current = true
        setIssue(response.issue)
        const textOnly = response.settings?.timestamps === 'text'
        setCoarse(textOnly)
        setCoarseSeconds(
          textOnly ? (response.settings?.chunk_seconds ?? DEFAULT_COARSE_SECONDS) : null,
        )
        setStatus(response.issue ? 'blocked' : 'ready')
      })
      .catch(() => {
        if (requestRef.current !== request) return
        if (hasConclusionRef.current) return
        setIssue(null)
        setCoarse(false)
        setCoarseSeconds(null)
        setStatus('failed')
      })
  }, [active])

  useEffect(() => {
    requestRef.current += 1
    hasConclusionRef.current = false
    if (!active) {
      setStatus('idle')
      setIssue(null)
      setCoarse(false)
      setCoarseSeconds(null)
      return
    }
    setStatus('checking')
    setIssue(null)
    setCoarse(false)
    setCoarseSeconds(null)
    refresh()
    const handleFocus = () => refresh()
    window.addEventListener('focus', handleFocus)
    return () => {
      requestRef.current += 1
      window.removeEventListener('focus', handleFocus)
    }
  }, [active, refresh])

  return {
    status: active ? (status === 'idle' ? 'checking' : status) : 'idle',
    issue: active ? issue : null,
    coarse: active && coarse,
    coarseSeconds: active ? coarseSeconds : null,
    refresh,
  }
}

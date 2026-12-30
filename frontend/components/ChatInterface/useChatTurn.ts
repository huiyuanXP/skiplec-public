import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { trackChatMessageSent, trackTokenDeducted } from '../../lib/analytics'
import { captureError } from '../../lib/errors'
import {
  followTurn,
  stopSubmitted,
  stopTurn,
  type AgentTurn,
  type SettledTurn,
  type TurnSnapshot,
} from '../../services/agentTurns'
import { ReplyNotReplaceableError, TurnActiveError } from '../../services/api/chatApi'
import { ApiError } from '../../services/api/client'
import { getSession, toMessage } from '../../services/chatHistoryService'
import type { ChatMessage } from '../../types'
import type { Submission } from './useChatSessions'

interface LiveReply extends Pick<AgentTurn, 'id' | 'parentId' | 'status'> {
  content: string
  steps: TurnSnapshot['steps']
  sources?: ChatMessage['sources']
}

interface Options {
  sessionId: () => string | null
  submit: (submission: Submission, signal?: AbortSignal) => Promise<AgentTurn>
  refresh: (messages: ChatMessage[], turn: AgentTurn | null) => void
  finish: (reply: ChatMessage, result: SettledTurn, submission?: Submission) => void
  conflict: (submission: Submission) => void
  report: (action: string, error: unknown) => void
  delivery?: (submission: Submission, delivered: boolean) => void
  staleRetry?: (submission: Submission) => void
}

interface Activity {
  controller: AbortController
  submitController: AbortController
  submission?: Submission
  turn?: AgentTurn
  stopping: boolean
  delivered?: boolean
}

function sourcesOf(snapshot: TurnSnapshot) {
  const sources = snapshot.meta.sources
  return Array.isArray(sources) && sources.length ? sources : undefined
}

function replyMessage(turn: AgentTurn, result: SettledTurn) {
  return toMessage({
    id: turn.id,
    parent_id: turn.parentId,
    role: 'assistant',
    content: result.content,
    timestamp: new Date().toISOString(),
    steps: [...result.steps],
    sources: sourcesOf(result),
    truncated: result.meta.truncated === true,
    output_truncated: result.outputTruncated,
    usage: result.usage,
    model: turn.model,
    provider: turn.provider,
    rewrite_of: turn.rewriteOf,
    status: result.status === 'failed' || result.status === 'stopped' ? result.status : undefined,
    error: result.error,
    error_kind: result.errorKind === 'insufficient_tokens' ? result.errorKind : undefined,
  })
}

const CHANNEL = 'skiplec-chat-turns'

export function useChatTurn(options: Options) {
  const [liveReply, setLiveReply] = useState<LiveReply | null>(null)
  const active = useRef<Activity | null>(null)
  const unsent = useRef<Submission | null>(null)
  const stopped = useRef(new Set<string>())
  const stopChecks = useRef(new Map<string, AbortController>())
  const mounted = useRef(false)
  const revision = useRef(0)
  const channel = useRef<BroadcastChannel | null>(null)
  const recovery = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const callbacks = useRef(options)
  useLayoutEffect(() => {
    callbacks.current = options
  })

  const detach = useCallback(() => {
    revision.current++
    clearTimeout(recovery.current)
    // A submission continues after the panel leaves; only the user stop cancels it.
    active.current?.controller.abort()
    active.current = null
    unsent.current = null
    setLiveReply(null)
  }, [])

  const settleDelivery = useCallback((activity: Activity, submission: Submission, delivered: boolean) => {
    if (activity.delivered === delivered) return
    activity.delivered = delivered
    callbacks.current.delivery?.(submission, delivered)
  }, [])

  const requestStop = useCallback((activity: Activity) => {
    if (!activity.turn) return
    void stopTurn(activity.turn.id).catch((error) => {
      if (active.current !== activity) return
      activity.stopping = false
      callbacks.current.report('Could not stop this reply.', error)
    })
  }, [])

  const { reload, follow } = useMemo(() => {
    async function reload(id: string, conflict?: AgentTurn, onLoaded?: () => void) {
      if (active.current || callbacks.current.sessionId() !== id) return
      const read = ++revision.current
      try {
        const session = await getSession(id)
        if (read !== revision.current || !session || callbacks.current.sessionId() !== id) return
        const pending = unsent.current
        const pendingId = pending?.request.turnId
        const activePending = pendingId !== undefined && session.activeTurn?.id === pendingId
        const storedPending = pendingId !== undefined && session.messages.some((message) => message.id === pendingId)
        // A timed-out submission stays retryable until the account confirms receipt.
        if (pending && !activePending && !storedPending) return
        if (pending) {
          unsent.current = null
          callbacks.current.delivery?.(pending, true)
        }
        const turn =
          session.activeTurn ?? (conflict && !session.messages.some((m) => m.id === conflict.id) ? conflict : null)
        callbacks.current.refresh([...session.messages], turn)
        if (!turn) {
          if (pendingId) stopped.current.delete(pendingId)
          onLoaded?.()
          return
        }
        const stoppedTurn = !!pendingId && pendingId === turn.id && stopped.current.delete(turn.id)
        follow(turn, pending && pendingId === turn.id ? pending : undefined, undefined, stoppedTurn)
        onLoaded?.()
      } catch (error) {
        if (read === revision.current) callbacks.current.report('Could not load this conversation.', error)
      }
    }

    // Reopening a session starts a fresh subscription. A submitted turn keeps its pending stop.
    function follow(turn: AgentTurn, submission?: Submission, pending?: Activity, stopNow = false) {
      if (!pending) detach()
      const activity: Activity =
        pending ?? {
          controller: new AbortController(),
          submitController: new AbortController(),
          submission,
          turn,
          stopping: stopNow,
        }
      activity.turn = turn
      if (stopNow) activity.stopping = true
      active.current = activity
      const { signal } = activity.controller
      const { id, parentId, status, conversationId } = turn
      setLiveReply({ id, parentId, status, content: '', steps: [] })
      if (stopNow) requestStop(activity)
      void followTurn(id, {
        signal,
        onUpdate(snapshot) {
          if (signal.aborted) return
          const { content, steps, status } = snapshot
          setLiveReply({ id, parentId, status, content, steps, sources: sourcesOf(snapshot) })
        },
      })
        .then((result) => {
          if (signal.aborted) return
          active.current = null
          setLiveReply(null)
          if (!result) {
            void reload(conversationId)
            return
          }
          callbacks.current.finish(replyMessage(turn, result), result, submission)
          if (result.lost) recovery.current = setTimeout(() => void reload(conversationId), 4000)
          // Only the initiating panel records usage and sends, including retries.
          if (!submission) return
          const { model, userMessage, replaceFrom } = submission.request
          if (result.usage) trackTokenDeducted({ model, ...result.usage, action_type: 'chat' })
          if (result.status === 'completed' && (userMessage || replaceFrom)) {
            const question = userMessage ?? submission.seed.find((message) => message.id === parentId)
            trackChatMessageSent({ model, has_quoted_context: !!question?.quotedText })
          }
        })
        .catch((error) => {
          if (signal.aborted) return
          active.current = null
          setLiveReply(null)
          callbacks.current.report('Could not load this conversation.', error)
        })
    }
    return { reload, follow }
  }, [detach, requestStop])

  const stop = useCallback(() => {
    const activity = active.current
    if (!activity || activity.stopping) return
    activity.stopping = true
    if (activity.turn) {
      requestStop(activity)
      return
    }
    const submission = activity.submission
    if (!submission) return
    activity.submitController.abort()
    active.current = null
    setLiveReply(null)
    unsent.current = submission
    stopped.current.add(submission.request.turnId)
    settleDelivery(activity, submission, false)

    // The request may already have reached the server without its answer reaching us.
    const check = new AbortController()
    stopChecks.current.set(submission.request.turnId, check)
    void stopSubmitted(submission.request.turnId, check.signal).finally(() => {
      if (stopChecks.current.get(submission.request.turnId) === check) {
        stopChecks.current.delete(submission.request.turnId)
      }
      if (unsent.current === submission) void reload(submission.conversationId)
    })

    const { request, conversationId } = submission
    const turn: AgentTurn = {
      id: request.turnId,
      conversationId,
      parentId: request.userMessage?.id ?? request.parentId ?? null,
      model: request.model,
      provider: request.provider ?? undefined,
      rewriteOf: request.rewriteOf,
      status: 'stopped',
    }
    const result: SettledTurn = {
      status: 'stopped',
      lost: false,
      content: '',
      steps: [],
      meta: {},
      clientError: true,
      outputTruncated: false,
    }
    callbacks.current.finish(replyMessage(turn, result), result, submission)
  }, [reload, requestStop, settleDelivery])

  const start = useCallback(
    (submission: Submission) => {
      if (active.current) return false
      const turnId = submission.request.turnId
      // Retrying a stopped submission ends the background check so it cannot stop the new turn.
      const check = stopChecks.current.get(turnId)
      if (check) {
        check.abort()
        stopChecks.current.delete(turnId)
      }
      stopped.current.delete(turnId)
      detach()
      const activity: Activity = {
        controller: new AbortController(),
        submitController: new AbortController(),
        submission,
        stopping: false,
      }
      active.current = activity
      const { turnId: id, userMessage, parentId } = submission.request
      setLiveReply({ id, parentId: userMessage?.id ?? parentId ?? null, status: 'running', content: '', steps: [] })
      void callbacks.current.submit(submission, activity.submitController.signal).then(
        (turn) => {
          activity.turn = turn
          if (unsent.current === submission) unsent.current = null
          settleDelivery(activity, submission, true)
          const current = active.current
          const superseded = current !== null && current !== activity
          if (activity.stopping && !superseded) requestStop(activity)
          if (channel.current) channel.current.postMessage(turn.conversationId)
          else if (typeof BroadcastChannel !== 'undefined') {
            // A POST can finish after this panel closed while another tab is still reading.
            const notification = new BroadcastChannel(CHANNEL)
            notification.postMessage(turn.conversationId)
            notification.close()
          }
          if (!mounted.current) return
          if (superseded) {
            if (callbacks.current.sessionId() === turn.conversationId) void reload(turn.conversationId)
            return
          }
          if (activity.stopping && current === null) {
            if (callbacks.current.sessionId() === turn.conversationId) follow(turn, submission, activity)
            return
          }
          if (active.current === activity) follow(turn, submission, activity)
          else if (callbacks.current.sessionId() === turn.conversationId) void reload(turn.conversationId)
        },
        (error) => {
          if (active.current !== activity) {
            // The panel left or the user stopped before the submission settled.
            if (!activity.stopping) settleDelivery(activity, submission, false)
            return
          }
          active.current = null
          setLiveReply(null)
          if (activity.stopping) return
          if (error instanceof ReplyNotReplaceableError) {
            settleDelivery(activity, submission, false)
            unsent.current = null
            if (callbacks.current.sessionId() === submission.conversationId) {
              callbacks.current.refresh([...submission.seed], null)
            }
            void reload(submission.conversationId, undefined, () => callbacks.current.staleRetry?.(submission))
            return
          }
          if (error instanceof TurnActiveError) {
            settleDelivery(activity, submission, false)
            callbacks.current.conflict(submission)
            void reload(error.turn.conversationId, error.turn)
            return
          }
          settleDelivery(activity, submission, false)
          unsent.current = submission
          const { request, conversationId } = submission
          const insufficient = error instanceof ApiError && error.statusCode === 402
          if (!insufficient) captureError(error, 'chat-send-message')
          const result: SettledTurn = {
            status: 'failed',
            lost: false,
            content: '',
            steps: [],
            meta: {},
            clientError: true,
            outputTruncated: false,
            error: error instanceof Error ? error.message : 'Failed to send message. Please try again.',
            errorKind: insufficient ? 'insufficient_tokens' : undefined,
          }
          const turn: AgentTurn = {
            id,
            conversationId,
            parentId: request.userMessage?.id ?? request.parentId ?? null,
            model: request.model,
            provider: request.provider ?? undefined,
            rewriteOf: request.rewriteOf,
            status: 'failed',
          }
          callbacks.current.finish(replyMessage(turn, result), result, submission)
        },
      )
      return true
    },
    [detach, follow, reload, requestStop, settleDelivery],
  )

  useLayoutEffect(() => {
    mounted.current = true
    const sync = () => {
      const id = callbacks.current.sessionId()
      if (id) void reload(id)
    }
    const visible = () => {
      if (document.visibilityState === 'visible') sync()
    }
    if (typeof BroadcastChannel !== 'undefined') {
      channel.current = new BroadcastChannel(CHANNEL)
      channel.current.onmessage = ({ data }) => {
        if (data === callbacks.current.sessionId()) sync()
      }
    }
    window.addEventListener('online', sync)
    document.addEventListener('visibilitychange', visible)
    return () => {
      mounted.current = false
      window.removeEventListener('online', sync)
      document.removeEventListener('visibilitychange', visible)
      channel.current?.close()
      channel.current = null
      detach()
    }
  }, [detach, reload])

  return { liveReply, start, stop, follow, detach, reload, unsent: unsent.current }
}

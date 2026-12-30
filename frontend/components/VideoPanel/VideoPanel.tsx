import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { formatVideoTime } from '@/lib/videoCitations'
import type { VideoFile } from '@/services/api/types'
import { contentLabel } from '@/lib/contentLabel'

/** A request to move the player to a second offset; `requestId` re-arms repeated jumps to the same time. */
export interface VideoJumpRequest {
  time: number
  requestId: number
  /** Play after seeking (citation activations); restored positions seek only. */
  autoplay: boolean
}

interface VideoPanelProps {
  video: VideoFile
  videoUrl: string
  jumpRequest?: VideoJumpRequest | null
  /** Called once when a jump request is accepted, so the owner can clear it and remounts do not replay it. */
  onJumpConsumed?: (requestId: number) => void
  /** Called with whole seconds when playback or seeking settles on a new position. */
  onTimeChange?: (seconds: number) => void
}

const MAX_VIDEO_RELOADS = 2
const MEDIA_ERR_NETWORK = 2

type PlaybackErrorKind = 'network' | 'format'

function classifyPlaybackError(error: MediaError | null | undefined): PlaybackErrorKind {
  return error?.code === MEDIA_ERR_NETWORK ? 'network' : 'format'
}

function withReloadAttempt(url: string, attempt: number): string {
  if (attempt === 0) return url
  return `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}`
}

function playSafely(video: HTMLVideoElement): void {
  try {
    const result = video.play?.()
    if (result && typeof result.catch === 'function') result.catch(() => undefined)
  } catch {
    // Playback can be rejected by the environment (for example a hidden panel); the controls stay usable.
  }
}

/**
 * Native video player for the current note's task video. The element streams from the authenticated
 * Range endpoint, so seeking and resuming work on local and object storage alike. A network error
 * after metadata loads reloads the stream through the API (refreshing a presigned redirect) while
 * restoring the position and play state; only an initial failure or exhausted reloads shows a message.
 */
export function VideoPanel({ video, videoUrl, jumpRequest, onJumpConsumed, onTimeChange }: VideoPanelProps): JSX.Element {
  const { t } = useTranslation()
  const videoRef = useRef<HTMLVideoElement>(null)
  const pendingJumpRef = useRef<{ time: number; autoplay: boolean } | null>(null)
  const processedRequestIdRef = useRef<number | null>(null)
  const lastReportedRef = useRef<number | null>(null)
  const metadataLoadedRef = useRef(false)
  const failureCountRef = useRef(0)
  const reloadNonceRef = useRef(0)
  const recoveryPositionRef = useRef<number | null>(null)
  const playingRef = useRef(false)
  const [displayTime, setDisplayTime] = useState(0)
  const [playbackError, setPlaybackError] = useState<PlaybackErrorKind | null>(null)
  const [reload, setReload] = useState({ url: videoUrl, nonce: 0 })
  const reloadNonce = reload.url === videoUrl ? reload.nonce : 0
  const sourceUrl = withReloadAttempt(videoUrl, reloadNonce)

  const report = useCallback(
    (value: number) => {
      const seconds = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0))
      setDisplayTime(seconds)
      if (lastReportedRef.current !== seconds) {
        lastReportedRef.current = seconds
        onTimeChange?.(seconds)
      }
    },
    [onTimeChange],
  )

  const applyPendingJump = useCallback((element: HTMLVideoElement) => {
    const pending = pendingJumpRef.current
    if (pending === null) return
    pendingJumpRef.current = null
    element.currentTime = Math.max(0, pending.time)
    if (pending.autoplay) playSafely(element)
  }, [])

  useEffect(() => {
    setDisplayTime(0)
    setPlaybackError(null)
    setReload({ url: videoUrl, nonce: 0 })
    lastReportedRef.current = null
    pendingJumpRef.current = null
    metadataLoadedRef.current = false
    failureCountRef.current = 0
    recoveryPositionRef.current = null
    playingRef.current = false
  }, [videoUrl])

  useEffect(() => {
    if (!jumpRequest || processedRequestIdRef.current === jumpRequest.requestId) return
    processedRequestIdRef.current = jumpRequest.requestId
    pendingJumpRef.current = { time: Math.max(0, Math.floor(jumpRequest.time)), autoplay: jumpRequest.autoplay }
    const element = videoRef.current
    if (element && element.readyState >= 1) applyPendingJump(element)
    onJumpConsumed?.(jumpRequest.requestId)
  }, [jumpRequest, videoUrl, applyPendingJump, onJumpConsumed])

  const handleLoadedMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    metadataLoadedRef.current = true
    applyPendingJump(event.currentTarget)
  }

  const handleTimeUpdate = (event: SyntheticEvent<HTMLVideoElement>) => {
    const element = event.currentTarget
    const recoveryPosition = recoveryPositionRef.current
    if (
      recoveryPosition !== null &&
      element.readyState >= 1 &&
      !element.paused &&
      element.currentTime > recoveryPosition + 1
    ) {
      failureCountRef.current = 0
      recoveryPositionRef.current = null
    }
    report(element.currentTime)
  }

  const handleError = (event: SyntheticEvent<HTMLVideoElement>) => {
    const element = event.currentTarget
    const kind = classifyPlaybackError(element.error)
    if (metadataLoadedRef.current && failureCountRef.current < MAX_VIDEO_RELOADS) {
      failureCountRef.current += 1
      metadataLoadedRef.current = false
      const savedTime = Number.isFinite(element.currentTime) ? Math.max(0, element.currentTime) : 0
      const wasPlaying = playingRef.current || !element.paused
      playingRef.current = wasPlaying
      recoveryPositionRef.current = savedTime
      pendingJumpRef.current = { time: savedTime, autoplay: wasPlaying }
      reloadNonceRef.current += 1
      setPlaybackError(null)
      setReload({ url: videoUrl, nonce: reloadNonceRef.current })
      return
    }
    setPlaybackError(kind)
  }

  const errorMessage =
    playbackError === 'network'
      ? t('Unable to load the video. Check your connection and try again.')
      : t('This browser cannot play this video format')

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="video-panel">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-1.5 text-xs">
        <span
          {...contentLabel(video.file_name)}
          className="min-w-0 truncate font-medium text-foreground"
          title={video.file_name}
        >
          {video.file_name}
        </span>
        <span className="shrink-0 font-mono text-muted-foreground" data-testid="video-current-time">
          {formatVideoTime(displayTime)}
        </span>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center bg-background">
        {playbackError ? (
          <p role="alert" className="px-4 text-center text-sm text-muted-foreground">
            {errorMessage}
          </p>
        ) : (
          <video
            ref={videoRef}
            key={`${videoUrl}#${reloadNonce}`}
            src={sourceUrl}
            controls
            playsInline
            preload="metadata"
            aria-label={t('Video player')}
            data-testid="video-player"
            onError={handleError}
            onLoadedMetadata={handleLoadedMetadata}
            onTimeUpdate={handleTimeUpdate}
            onSeeked={handleTimeUpdate}
            onPlay={() => {
              playingRef.current = true
            }}
            onPause={() => {
              playingRef.current = false
            }}
            onEnded={() => {
              playingRef.current = false
            }}
            className="h-full w-full object-contain"
          />
        )}
      </div>
    </div>
  )
}

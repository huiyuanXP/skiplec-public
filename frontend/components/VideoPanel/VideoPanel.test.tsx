import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { VideoPanel, type VideoJumpRequest } from './VideoPanel'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const video = { file_name: 'lecture.mp4', content_type: 'video/mp4', size: 100, modified_at: 10 }

function setMediaError(element: HTMLVideoElement, code: number) {
  Object.defineProperty(element, 'error', { configurable: true, value: { code } })
}

function setMediaState(element: HTMLVideoElement, readyState: number, currentTime: number, duration = 120) {
  Object.defineProperty(element, 'readyState', { configurable: true, value: readyState })
  Object.defineProperty(element, 'currentTime', {
    configurable: true,
    get: () => currentTime,
    set: (value: number) => {
      currentTime = value
    },
  })
  Object.defineProperty(element, 'duration', { configurable: true, value: duration })
}

function setPaused(element: HTMLVideoElement, paused: boolean) {
  Object.defineProperty(element, 'paused', { configurable: true, value: paused })
}

describe('VideoPanel', () => {
  const play = vi.fn().mockResolvedValue(undefined)

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders a native video element with controls for the stream URL', () => {
    render(<VideoPanel video={video} videoUrl="https://api.example.com/video/lecture.mp4" />)
    const element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element.tagName).toBe('VIDEO')
    expect(element).toHaveAttribute('src', 'https://api.example.com/video/lecture.mp4')
    expect(element).toHaveAttribute('controls')
    expect(element).toHaveAttribute('playsinline')
    expect(element).toHaveAttribute('preload', 'metadata')
    expect(element).toHaveAttribute('aria-label', 'Video player')
    expect(screen.getByText('lecture.mp4')).toBeInTheDocument()
    expect(screen.getByTestId('video-current-time')).toHaveTextContent('00:00')
  })

  it('seeks and plays once metadata is ready', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(play)
    const { rerender } = render(
      <VideoPanel video={video} videoUrl="u" jumpRequest={{ time: 0, requestId: 0, autoplay: true }} />,
    )
    const element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 0, 0)

    rerender(<VideoPanel video={video} videoUrl="u" jumpRequest={{ time: 90, requestId: 1, autoplay: true }} />)
    expect(element.currentTime).toBe(0)
    expect(play).not.toHaveBeenCalled()

    fireEvent.loadedMetadata(element)
    expect(element.currentTime).toBe(90)
    expect(play).toHaveBeenCalledTimes(1)
  })

  it('applies a jump immediately when metadata is already loaded', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    const { rerender } = render(<VideoPanel video={video} videoUrl="u" />)
    const element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 4, 0)

    rerender(<VideoPanel video={video} videoUrl="u" jumpRequest={{ time: 42, requestId: 1, autoplay: true }} />)
    expect(element.currentTime).toBe(42)
    expect(playMock).toHaveBeenCalledTimes(1)

    rerender(<VideoPanel video={video} videoUrl="u" jumpRequest={{ time: 42, requestId: 2, autoplay: true }} />)
    expect(playMock).toHaveBeenCalledTimes(2)
  })

  it('consumes each jump request once so remounting does not replay it', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    const onConsumed = vi.fn()
    function Harness() {
      const [visible, setVisible] = useState(true)
      const [request, setRequest] = useState<VideoJumpRequest | null>({ time: 90, requestId: 7, autoplay: true })
      return (
        <>
          {visible && (
            <VideoPanel
              video={video}
              videoUrl="u"
              jumpRequest={request}
              onJumpConsumed={(requestId) => {
                onConsumed(requestId)
                setRequest((current) => (current?.requestId === requestId ? null : current))
              }}
            />
          )}
          <button type="button" onClick={() => setVisible((value) => !value)}>
            toggle
          </button>
        </>
      )
    }
    const { getByText, getByTestId } = render(<Harness />)
    const element = getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)
    expect(element.currentTime).toBe(90)
    expect(playMock).toHaveBeenCalledTimes(1)
    expect(onConsumed).toHaveBeenCalledTimes(1)
    expect(onConsumed).toHaveBeenCalledWith(7)

    fireEvent.click(getByText('toggle'))
    fireEvent.click(getByText('toggle'))
    const remounted = getByTestId('video-player') as HTMLVideoElement
    setMediaState(remounted, 1, 0)
    fireEvent.loadedMetadata(remounted)
    expect(remounted.currentTime).toBe(0)
    expect(playMock).toHaveBeenCalledTimes(1)
    expect(onConsumed).toHaveBeenCalledTimes(1)
  })

  it('seeks without playing when autoplay is false', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    render(
      <VideoPanel video={video} videoUrl="u" jumpRequest={{ time: 42, requestId: 1, autoplay: false }} />,
    )
    const element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 0, 0)
    fireEvent.loadedMetadata(element)
    expect(element.currentTime).toBe(42)
    expect(playMock).not.toHaveBeenCalled()
  })

  it('shows an error message when the browser cannot play the video', () => {
    const { rerender } = render(<VideoPanel video={video} videoUrl="u" />)
    fireEvent.error(screen.getByTestId('video-player'))
    expect(screen.getByRole('alert')).toHaveTextContent('This browser cannot play this video format')
    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument()

    rerender(<VideoPanel video={video} videoUrl="next" />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByTestId('video-player')).toHaveAttribute('src', 'next')
  })

  it('reloads a fresh stream after an expired playback error and restores time and playback', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    const first = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(first, 1, 12.5)
    fireEvent.loadedMetadata(first)
    Object.defineProperty(first, 'currentTime', { configurable: true, value: 37 })
    fireEvent.play(first)
    setMediaError(first, 2)
    fireEvent.error(first)

    const reloaded = screen.getByTestId('video-player') as HTMLVideoElement
    expect(reloaded).not.toBe(first)
    expect(reloaded).toHaveAttribute('src', '/api/video/lecture.mp4?retry=1')
    setMediaState(reloaded, 1, 0)
    fireEvent.loadedMetadata(reloaded)
    expect(reloaded.currentTime).toBe(37)
    expect(playMock).toHaveBeenCalledTimes(1)
  })

  it('restores a paused position without resuming playback after a stream reload', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    const first = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(first, 1, 18.4)
    fireEvent.loadedMetadata(first)
    setMediaError(first, 2)
    fireEvent.error(first)

    const reloaded = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(reloaded, 1, 0)
    fireEvent.loadedMetadata(reloaded)
    expect(reloaded.currentTime).toBe(18.4)
    expect(playMock).not.toHaveBeenCalled()
  })

  it('recovers again when a second stream expires after metadata reloads', () => {
    const playMock = vi.fn().mockResolvedValue(undefined)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    const first = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(first, 1, 12.5)
    fireEvent.loadedMetadata(first)
    Object.defineProperty(first, 'currentTime', { configurable: true, value: 37 })
    fireEvent.play(first)
    setMediaError(first, 2)
    fireEvent.error(first)

    const second = screen.getByTestId('video-player') as HTMLVideoElement
    expect(second).not.toBe(first)
    expect(second).toHaveAttribute('src', '/api/video/lecture.mp4?retry=1')
    setMediaState(second, 1, 0)
    fireEvent.loadedMetadata(second)
    expect(second.currentTime).toBe(37)
    fireEvent.timeUpdate(second)

    setMediaError(second, 2)
    fireEvent.error(second)

    const third = screen.getByTestId('video-player') as HTMLVideoElement
    expect(third).not.toBe(second)
    expect(third).toHaveAttribute('src', '/api/video/lecture.mp4?retry=2')
    setMediaState(third, 1, 0)
    fireEvent.loadedMetadata(third)
    expect(third.currentTime).toBe(37)
    expect(playMock).toHaveBeenCalledTimes(2)
  })

  it('stops reloading after consecutive failures even when metadata keeps loading', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    let element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 1, 5)
    fireEvent.loadedMetadata(element)

    for (const attempt of [1, 2]) {
      setMediaError(element, 3)
      fireEvent.error(element)
      element = screen.getByTestId('video-player') as HTMLVideoElement
      expect(element).toHaveAttribute('src', `/api/video/lecture.mp4?retry=${attempt}`)
      setMediaState(element, 1, 0)
      fireEvent.loadedMetadata(element)
      fireEvent.timeUpdate(element)
    }

    setMediaError(element, 3)
    fireEvent.error(element)
    expect(screen.getByRole('alert')).toHaveTextContent('This browser cannot play this video format')
    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument()
  })

  it('resets the failure count after playback genuinely advances past the recovered position', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    let element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 1, 5)
    fireEvent.loadedMetadata(element)
    fireEvent.play(element)
    setMediaError(element, 2)
    fireEvent.error(element)

    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/lecture.mp4?retry=1')
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)
    setPaused(element, false)
    element.currentTime = 7
    fireEvent.timeUpdate(element)

    setMediaError(element, 2)
    fireEvent.error(element)
    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/lecture.mp4?retry=2')
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)
    fireEvent.timeUpdate(element)

    setMediaError(element, 2)
    fireEvent.error(element)
    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/lecture.mp4?retry=3')
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)

    setMediaError(element, 2)
    fireEvent.error(element)
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to load the video. Check your connection and try again.')
  })

  it('resets the failure count when switching videos while keeping retry nonces unique', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const { rerender } = render(<VideoPanel video={video} videoUrl="/api/video/first.mp4" />)
    let element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 1, 5)
    fireEvent.loadedMetadata(element)
    for (const attempt of [1, 2]) {
      setMediaError(element, 2)
      fireEvent.error(element)
      element = screen.getByTestId('video-player') as HTMLVideoElement
      expect(element).toHaveAttribute('src', `/api/video/first.mp4?retry=${attempt}`)
      setMediaState(element, 1, 0)
      fireEvent.loadedMetadata(element)
      fireEvent.timeUpdate(element)
    }

    rerender(<VideoPanel video={video} videoUrl="/api/video/second.mp4" />)
    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/second.mp4')
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)
    setMediaError(element, 2)
    fireEvent.error(element)
    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/second.mp4?retry=3')
    setMediaState(element, 1, 0)
    fireEvent.loadedMetadata(element)
    setMediaError(element, 2)
    fireEvent.error(element)
    element = screen.getByTestId('video-player') as HTMLVideoElement
    expect(element).toHaveAttribute('src', '/api/video/second.mp4?retry=4')
  })

  it('shows a network message distinct from the format message after bounded reloads', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    render(<VideoPanel video={video} videoUrl="/api/video/lecture.mp4" />)
    let element = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaState(element, 1, 5)
    fireEvent.loadedMetadata(element)

    for (const attempt of [1, 2]) {
      setMediaError(element, 2)
      fireEvent.error(element)
      element = screen.getByTestId('video-player') as HTMLVideoElement
      expect(element).toHaveAttribute('src', `/api/video/lecture.mp4?retry=${attempt}`)
      setMediaState(element, 1, 0)
      fireEvent.loadedMetadata(element)
    }

    setMediaError(element, 2)
    fireEvent.error(element)
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to load the video. Check your connection and try again.')
    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument()
  })

  it('distinguishes initial network and unsupported-format failures', () => {
    const { unmount } = render(<VideoPanel video={video} videoUrl="u" />)
    const network = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaError(network, 2)
    fireEvent.error(network)
    expect(screen.getByRole('alert')).toHaveTextContent('Unable to load the video. Check your connection and try again.')
    unmount()

    render(<VideoPanel video={video} videoUrl="u" />)
    const unsupported = screen.getByTestId('video-player') as HTMLVideoElement
    setMediaError(unsupported, 4)
    fireEvent.error(unsupported)
    expect(screen.getByRole('alert')).toHaveTextContent('This browser cannot play this video format')
  })

  it('shows playback time and reports settled seconds', () => {
    const onTimeChange = vi.fn()
    render(<VideoPanel video={video} videoUrl="u" onTimeChange={onTimeChange} />)
    const element = screen.getByTestId('video-player') as HTMLVideoElement
    Object.defineProperty(element, 'currentTime', { configurable: true, value: 73.8 })

    fireEvent.timeUpdate(element)
    expect(screen.getByTestId('video-current-time')).toHaveTextContent('01:13')
    expect(onTimeChange).toHaveBeenLastCalledWith(73)

    fireEvent.seeked(element)
    expect(onTimeChange).toHaveBeenLastCalledWith(73)
    expect(onTimeChange).toHaveBeenCalledTimes(1)
  })
})

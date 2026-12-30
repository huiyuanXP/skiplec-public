import type { ScreenshotFailure } from '@/services/api'

export function screenshotFailure(failure: ScreenshotFailure): {
  key: string
  values?: Record<string, number>
  replaceRecording: boolean
} {
  const { reason, readable_seconds, expected_seconds } = failure
  if (reason === 'incomplete' && readable_seconds !== null && expected_seconds !== null) {
    return {
      key: 'The recording is incomplete, with only {{readable}} of {{expected}} seconds readable, so this note has no recording screenshots.',
      values: {
        readable: Math.floor(readable_seconds),
        expected: Math.ceil(expected_seconds),
      },
      replaceRecording: true,
    }
  }
  if (reason !== 'failed') {
    return {
      key: 'The video in the recording could not be read, so this note has no recording screenshots.',
      replaceRecording: true,
    }
  }
  return {
    key: 'Taking screenshots from the recording failed, so this note has no recording screenshots.',
    replaceRecording: false,
  }
}

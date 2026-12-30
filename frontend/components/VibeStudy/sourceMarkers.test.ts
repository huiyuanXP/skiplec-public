import { describe, expect, it } from 'vitest'
import { plainSourceMarkers } from './sourceMarkers'

describe('plainSourceMarkers', () => {
  it('turns the agent slide marker into a readable page label', () => {
    expect(plainSourceMarkers('It drops the observation. *slides-[be1eb014_004]*')).toBe(
      'It drops the observation. (p.4)',
    )
  })

  it('turns a video frame marker into its timestamp and drops page-zero markers', () => {
    expect(plainSourceMarkers('Seen at *frames-[12:30]* and *slides-[be1eb014_000]*.')).toBe('Seen at (12:30) and .')
  })

  it('leaves text without markers unchanged', () => {
    expect(plainSourceMarkers('Plain $x_t$ text.')).toBe('Plain $x_t$ text.')
  })
})

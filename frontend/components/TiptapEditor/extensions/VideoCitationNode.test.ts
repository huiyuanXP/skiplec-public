import { describe, expect, it } from 'vitest'
import StarterKit from '@tiptap/starter-kit'
import { generateHTML, generateJSON } from '@tiptap/core'
import { VideoCitationNode } from './VideoCitationNode'

const extensions = [StarterKit, VideoCitationNode]

describe('VideoCitationNode', () => {
  it('parses explicit video citation attributes into an inline atom node', () => {
    const json = generateJSON(
      '<p>Watch <span data-video-citation="" data-time="01:30" data-label="Intro" data-video="lecture.mp4"></span> now</p>',
      extensions,
    )
    const paragraph = json.content?.[0]
    expect(paragraph?.content?.map((child: { type: string }) => child.type)).toEqual([
      'text',
      'videoCitation',
      'text',
    ])
    expect(paragraph?.content?.[1].attrs).toEqual({ time: 90, label: 'Intro', video: 'lecture.mp4' })
  })

  it('renders the citation attributes back to HTML for markdown round-trip', () => {
    const json = generateJSON(
      '<p><span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span></p>',
      extensions,
    )
    const html = generateHTML(json, extensions)
    expect(html).toContain('data-video-citation=""')
    expect(html).toContain('data-time="90"')
    expect(html).toContain('data-label="Intro"')
    expect(html).toContain('data-video="lecture.mp4"')
  })

  it('defaults the label and video for frame references without a video name', () => {
    const json = generateJSON(
      '<p><span data-video-citation="" data-time="135"></span></p>',
      extensions,
    )
    const html = generateHTML(json, extensions)
    expect(html).toContain('data-time="135"')
    expect(html).toContain('data-label="02:15"')
    expect(html).not.toContain('data-video=')
  })
})

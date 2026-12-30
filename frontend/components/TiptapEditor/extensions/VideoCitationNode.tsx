import { useSyncExternalStore } from 'react'
import { Node, mergeAttributes } from '@tiptap/core'
import { NodeViewWrapper, NodeViewProps, ReactNodeViewRenderer } from '@tiptap/react'
import { VideoCitationPill } from '../../VideoCitationPill'
import { formatVideoTime, makeVideoReference, parseVideoTime } from '@/lib/videoCitations'
import { createVideoCitationVisibility, type VideoCitationVisibility } from './videoCitationVisibility'

function VideoCitationView({ node, extension }: NodeViewProps) {
  const time = Number(node.attrs.time) || 0
  const reference = makeVideoReference(time, {
    fileName: node.attrs.video,
    label: node.attrs.label,
  }) ?? { fileName: '', time: 0, label: '00:00' }
  const options = extension.options as VideoCitationNodeOptions
  const enabled = useSyncExternalStore(
    options.videoCitationVisibility.subscribe,
    options.videoCitationVisibility.getSnapshot,
    options.videoCitationVisibility.getSnapshot,
  )
  return (
    <NodeViewWrapper as="span" className="video-citation-node-wrapper">
      <span contentEditable={false}>
        {enabled ? (
          <VideoCitationPill reference={reference} basePath={options.basePath || ''} />
        ) : (
          <span className="video-citation-label" data-video-time={reference.time}>
            {reference.label}
          </span>
        )}
      </span>
    </NodeViewWrapper>
  )
}

export interface VideoCitationNodeOptions {
  /** Task file base path for referencing frame preview images. */
  basePath: string
  /** Live switch for clickable capsules; disabled views show only the time label. */
  videoCitationVisibility: VideoCitationVisibility
}

/**
 * Inline atom node for explicit video citations: `<span data-video-citation data-time data-label data-video>`.
 * Clicking the rendered capsule dispatches `video-jump`; the note editor round-trips the attributes.
 */
export const VideoCitationNode = Node.create<VideoCitationNodeOptions>({
  name: 'videoCitation',
  group: 'inline',
  inline: true,
  atom: true,

  addOptions() {
    return {
      basePath: '',
      videoCitationVisibility: createVideoCitationVisibility(false),
    }
  },

  addAttributes() {
    return {
      time: {
        default: 0,
        parseHTML: (element) => parseVideoTime(element.getAttribute('data-time')) ?? 0,
      },
      label: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-label') || '',
      },
      video: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-video') || '',
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-video-citation]' }]
  },

  renderHTML({ node }) {
    const time = Number(node.attrs.time) || 0
    const label = node.attrs.label || formatVideoTime(time)
    const video = node.attrs.video || ''
    return [
      'span',
      mergeAttributes({
        'data-video-citation': '',
        'data-time': String(time),
        'data-label': label,
        ...(video ? { 'data-video': video } : {}),
      }),
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(VideoCitationView)
  },
})

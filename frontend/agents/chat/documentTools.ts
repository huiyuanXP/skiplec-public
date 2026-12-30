import type { AgentToolResult } from '@mariozechner/pi-agent-core'
import type { ImageContent, TextContent } from '@mariozechner/pi-ai'
import {
  sourceDocumentContext,
  sourcePageImages,
  sourcePageText,
  sourceTranscript,
  sourceVideoFrames,
  type SourceResponse,
} from '@skiplec/client'
import { createOperationTool } from '../../../agents/core/index.ts'
import type { ChatResourceScope } from '../../services/api'
import { operations } from '../../services/api/operations'

const CONTINUATION_HINT =
  'This is only part of the document. To read on, call read_current_document again with the same query and sources and offset '

/** What the step trail and Agent state keep; image bytes go only to the model. */
export type SourceToolDetails = Omit<SourceResponse, 'images'> & { image_count: number }

function sourceResult(output: SourceResponse, emptyText: string): AgentToolResult<SourceToolDetails> {
  const images = output.images ?? []
  const content: (TextContent | ImageContent)[] = [{ type: 'text', text: output.content || emptyText }]
  for (const image of images) content.push({ type: 'image', data: image.data, mimeType: image.mime_type })
  return {
    content,
    details: {
      content: output.content,
      items: output.items,
      truncated: output.truncated,
      image_count: images.length,
    },
  }
}

export function createCurrentDocumentTool(scope: ChatResourceScope) {
  return createOperationTool(operations, sourceDocumentContext, {
    name: 'read_current_document',
    label: 'Read current document',
    bound: { resource_scope: scope },
    toResult: (output) => {
      const content: TextContent[] = []
      if (output.truncated && output.next_offset !== null) {
        content.push({
          type: 'text',
          text: `${CONTINUATION_HINT}${output.next_offset}.`,
        })
      }
      content.push({
        type: 'text',
        text: output.content || 'No matching content was found in the current document.',
      })
      return { content, details: output }
    },
  })
}

export function createPageTextTool(scope: ChatResourceScope) {
  return createOperationTool(operations, sourcePageText, {
    name: 'get_page_text',
    label: 'Read page text',
    bound: { resource_scope: scope },
    toResult: (output) => sourceResult(output, 'No page text was found.'),
  })
}

export function createPageImageTool(scope: ChatResourceScope) {
  return createOperationTool(operations, sourcePageImages, {
    name: 'get_page_image',
    label: 'View page image',
    bound: { resource_scope: scope },
    toResult: (output) => sourceResult(output, 'No page image was available.'),
  })
}

export function createVideoFramesTool(scope: ChatResourceScope) {
  return createOperationTool(operations, sourceVideoFrames, {
    name: 'get_video_frames',
    label: 'View video frames',
    bound: { resource_scope: scope },
    toResult: (output) => sourceResult(output, 'No video frames were found.'),
  })
}

export function createTranscriptTool(scope: ChatResourceScope) {
  return createOperationTool(operations, sourceTranscript, {
    name: 'get_transcript',
    label: 'Read transcript',
    bound: { resource_scope: scope },
    toResult: (output) => sourceResult(output, 'No transcript text was found.'),
  })
}

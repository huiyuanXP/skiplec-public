import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  IMAGE_REJECTION_MESSAGE,
  MAX_CHAT_ATTACHMENTS,
  MAX_SCOPE_COURSES,
  MAX_SCOPE_NOTES,
  MAX_TOTAL_IMAGE_BYTES,
  TEXT_ONLY_MODEL_MARKERS,
  modelAcceptsImages,
} from './chatLimits'

function backendStringList(name: string, file: string): string[] {
  const source = readFileSync(resolve(process.cwd(), file), 'utf8')
  const match = source.match(new RegExp(`^${name}\\s*=\\s*\\(([\\s\\S]*?)\\)`, 'm'))
  if (!match) throw new Error(`Missing backend constant ${name}`)
  return [...match[1].matchAll(/"([^"]*)"/g)].map((entry) => entry[1])
}

function backendConstant(name: string, file = 'backend/app/chat/schemas.py'): number {
  const source = readFileSync(resolve(process.cwd(), file), 'utf8')
  const match = source.match(new RegExp(`^${name}\\s*=\\s*([\\d_\\s*]+)\\s*$`, 'm'))
  if (!match) throw new Error(`Missing backend constant ${name}`)
  return match[1]
    .split('*')
    .map((part) => Number(part.trim().replaceAll('_', '')))
    .reduce((product, value) => product * value, 1)
}

describe('chat limits', () => {
  it('matches the backend chat scope and attachment limits', () => {
    expect(MAX_CHAT_ATTACHMENTS).toBe(backendConstant('MAX_CHAT_ATTACHMENTS'))
    expect(MAX_SCOPE_NOTES).toBe(backendConstant('MAX_SCOPE_NOTES'))
    expect(MAX_SCOPE_COURSES).toBe(backendConstant('MAX_SCOPE_COURSES'))
    expect(MAX_TOTAL_IMAGE_BYTES).toBe(
      backendConstant('MAX_TOTAL_IMAGE_BYTES', 'backend/app/chat/attachments.py'),
    )
  })

  it('mirrors the backend text-only model markers and image rejection message', () => {
    expect(TEXT_ONLY_MODEL_MARKERS).toEqual(
      backendStringList('_TEXT_ONLY_MODEL_MARKERS', 'backend/app/chat/attachments.py'),
    )
    expect(IMAGE_REJECTION_MESSAGE).toBe(
      backendStringList('IMAGE_REJECTION_MESSAGE', 'backend/app/chat/attachments.py').join(''),
    )
    expect(modelAcceptsImages('deepseek-chat')).toBe(false)
    expect(modelAcceptsImages('gpt-3.5-turbo')).toBe(false)
    expect(modelAcceptsImages('text-embedding-3-small')).toBe(false)
    expect(modelAcceptsImages('gpt-4o-mini')).toBe(true)
    expect(modelAcceptsImages('gpt-4.1-context-preview')).toBe(true)
  })
})

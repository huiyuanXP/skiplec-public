import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_SCOPE_COURSES,
  MAX_SCOPE_NOTES,
  MAX_TOTAL_IMAGE_BYTES,
} from './chatLimits'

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
})

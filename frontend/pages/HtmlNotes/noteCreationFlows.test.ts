/**
 * Tests for task folder identifier format consistency.
 *
 * Regression tests for the mixed-task issue where frontend and backend
 * generated different task_folder formats, causing S3 path mismatches.
 *
 * See: docs/mixed-task-issue-diagnosis-2026-02-14.md
 */
import { describe, it, expect } from 'vitest'

/**
 * Replicate the frontend createTaskFolder() logic here for testing.
 * This must stay in sync with noteCreationFlows.ts:createTaskFolder().
 */
function createTaskFolder(): string {
  const now = new Date()
  const yy = String(now.getFullYear()).slice(2)
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  const hh = String(now.getHours()).padStart(2, '0')
  const min = String(now.getMinutes()).padStart(2, '0')
  const random = Math.random().toString(16).substring(2, 8).padEnd(6, '0')
  return `${yy}-${mm}-${dd}-${hh}-${min}-${random}`
}

// The canonical format: YY-MM-DD-HH-MM-XXXXXX (date + time + 6 hex chars)
const TASK_ID_PATTERN = /^\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$/

describe('createTaskFolder', () => {
  it('produces format YY-MM-DD-HH-MM-XXXXXX', () => {
    const result = createTaskFolder()
    expect(result).toMatch(TASK_ID_PATTERN)
  })

  it('starts with today date and time', () => {
    const result = createTaskFolder()
    const now = new Date()
    const yy = String(now.getFullYear()).slice(2)
    const mm = String(now.getMonth() + 1).padStart(2, '0')
    const dd = String(now.getDate()).padStart(2, '0')
    const hh = String(now.getHours()).padStart(2, '0')
    const min = String(now.getMinutes()).padStart(2, '0')
    expect(result.startsWith(`${yy}-${mm}-${dd}-${hh}-${min}-`)).toBe(true)
  })

  it('random suffix is exactly 6 hex characters', () => {
    const result = createTaskFolder()
    const randomPart = result.slice(15) // after YY-MM-DD-HH-MM- (15 chars incl. trailing hyphen)
    expect(randomPart).toHaveLength(6)
    expect(randomPart).toMatch(/^[0-9a-f]{6}$/)
  })

  it('total length is 21 characters', () => {
    // YY-MM-DD-HH-MM-XXXXXX = 2+1+2+1+2+1+2+1+2+1+6 = 21
    const result = createTaskFolder()
    expect(result).toHaveLength(21)
  })

  it('generates unique values across 50 calls', () => {
    const results = new Set(Array.from({ length: 50 }, () => createTaskFolder()))
    expect(results.size).toBe(50)
  })

  it('contains only lowercase hex in random part', () => {
    for (let i = 0; i < 20; i++) {
      const result = createTaskFolder()
      const randomPart = result.slice(15)
      expect(randomPart).toBe(randomPart.toLowerCase())
    }
  })
})

describe('format consistency with backend', () => {
  it('matches the same canonical regex as backend tests', () => {
    // This regex is identical to TASK_ID_PATTERN in
    // backend/tests/document_parsing/test_task_identifier_format.py
    const backendRegex = /^\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$/
    for (let i = 0; i < 20; i++) {
      const result = createTaskFolder()
      expect(result).toMatch(backendRegex)
    }
  })

  it('old frontend format does NOT match canonical', () => {
    const oldFormat = '26-02-14-18-06-18-044-8e74'
    expect(oldFormat).not.toMatch(TASK_ID_PATTERN)
  })

  it('old format without time (YY-MM-DD-XXXXXX) does NOT match canonical', () => {
    const oldFormat = '26-02-14-a3b7f2'
    expect(oldFormat).not.toMatch(TASK_ID_PATTERN)
  })
})

describe('backend validation compatibility', () => {
  it('passes alphanumeric+hyphen validation', () => {
    // Backend _TASK_FOLDER_PATTERN = /^[a-zA-Z0-9_\-]+$/
    const backendValidation = /^[a-zA-Z0-9_-]+$/
    for (let i = 0; i < 20; i++) {
      const result = createTaskFolder()
      expect(result).toMatch(backendValidation)
    }
  })

  it('contains no path traversal characters', () => {
    for (let i = 0; i < 20; i++) {
      const result = createTaskFolder()
      expect(result).not.toContain('..')
      expect(result).not.toContain('/')
      expect(result).not.toContain('\\')
    }
  })
})

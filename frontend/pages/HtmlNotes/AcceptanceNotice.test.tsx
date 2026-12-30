import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { initReactI18next } from 'react-i18next'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type NoteAcceptance } from '@/services/api'
import { restoreNoteVersion } from '@/services/noteContentService'
import { createLocaleI18n } from '@/test/localeI18n'
import { AcceptanceNotice } from './AcceptanceNotice'

const i18n = createLocaleI18n('en', initReactI18next)
vi.mock('@/services/noteContentService', () => ({ restoreNoteVersion: vi.fn() }))
const onRestored = vi.fn()

function issue(code: string, kind = 'note.final'): NoteAcceptance['issues'][number] {
  return { kind, code, severity: 'error', message: 'Internal validator detail', location: null }
}

function Destination() {
  const { pathname, search } = useLocation()
  return <output>{pathname + search}</output>
}

function TestNotice({ acceptance, chaptered }: { acceptance?: NoteAcceptance | null; chaptered: boolean }) {
  const [restoring, setRestoring] = useState(false)
  return (
    <MemoryRouter>
      <AcceptanceNotice
        note={{ task_id: 'note 1', chaptered, acceptance }}
        restoring={restoring}
        setRestoring={setRestoring}
        prepareRestore={async () => 3}
        onRestored={onRestored}
      />
      <Destination />
    </MemoryRouter>
  )
}

function notice(acceptance?: NoteAcceptance | null, chaptered = true) {
  return <TestNotice acceptance={acceptance} chaptered={chaptered} />
}

const report = { report_id: 'first', previous_version_id: null, issues: [issue('unsupported_citations')] }

afterEach(async () => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  await i18n.changeLanguage('en')
})

describe('AcceptanceNotice', () => {
  it('offers the previous version only when available and locks the actions during restore', async () => {
    await i18n.changeLanguage('zh')
    const view = render(notice(report))
    expect(screen.queryByRole('button', { name: '恢复上一版' })).not.toBeInTheDocument()
    view.rerender(notice({ ...report, previous_version_id: 'previous' }))
    const actions = screen.getAllByRole('button')
    expect(actions.map((button) => button.textContent)).toEqual(['知道了', '恢复上一版', '重新生成'])
    expect(actions[1]).toHaveAttribute('data-tooltip')
    let reject!: (error: Error) => void
    vi.mocked(restoreNoteVersion).mockImplementationOnce(
      () => new Promise((_, fail) => {
        reject = fail
      }),
    )
    await userEvent.click(actions[1])
    expect(restoreNoteVersion).toHaveBeenCalledWith('note 1', 'previous', 3)
    for (const button of actions) expect(button).toBeDisabled()
    reject(new ApiError('Conflict', 409, 'Conflict'))
    expect(await screen.findByRole('alert')).toHaveTextContent('版本历史')
    expect(onRestored).not.toHaveBeenCalled()

    const restored = { success: true, version: 4, content: '# Good', saved_at: '' }
    vi.mocked(restoreNoteVersion).mockResolvedValueOnce(restored)
    await userEvent.click(screen.getByRole('button', { name: '恢复上一版' }))
    expect(onRestored).toHaveBeenCalledWith('note 1', restored)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('groups by kind and code, and counts every issue beyond the first five reasons', async () => {
    await i18n.changeLanguage('zh')
    const slide = issue('invalid_image', 'slides.pages')
    const time = issue('timestamp_after_end', 'recording.transcript')
    render(
      notice({
        report_id: 'mixed',
        previous_version_id: null,
        issues: [
          slide,
          issue('invalid_image', 'recording.frame'),
          issue('low_page_coverage'),
          issue('unsupported_citations'),
          issue('empty_section'),
          time,
          slide,
          time,
          issue('wrong_language'),
        ],
      }),
    )

    expect(screen.getByRole('region', { name: '这篇笔记有 9 处需要留意。' })).toBeInTheDocument()
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(5)
    expect(items[0]).toHaveTextContent('课件图片无法打开，请查看原课件。（2 处）')
    expect(items[1]).toHaveTextContent('录屏截图无法打开，请检查视频画面。')
    expect(items[2]).toHaveTextContent('笔记只引用了少量课件页')
    expect(items[3]).toHaveTextContent('部分引用和正文可能不符')
    expect(screen.getByText('另有 3 处')).toBeInTheDocument()
    expect(screen.getByText('请检查录音和字幕是否对应。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新生成' })).toHaveAttribute('data-tooltip')
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()
  })

  it.each([
    ['en', 'Check this part against the source materials.'],
    ['zh', '部分内容需要核对，请对照原始材料查看。'],
  ])('uses a student-facing fallback in %s for an unknown code', async (language, fallback) => {
    await i18n.changeLanguage(language)
    render(notice({ ...report, report_id: 'unknown', issues: [issue('future_code')] }))
    expect(screen.getByText(fallback)).toBeInTheDocument()
    expect(screen.queryByText(/future_code|Internal validator detail/)).not.toBeInTheDocument()
  })

  it.each([
    { issues: report.issues, chaptered: true, query: '?steps=outline' },
    { issues: report.issues, chaptered: false, query: '' },
    { issues: [issue('missing_page', 'slides.page_text')], chaptered: true, query: '?changed=slides' },
    { issues: [issue('negative_span', 'recording.transcript')], chaptered: true, query: '?changed=media' },
    {
      issues: [
        issue('empty_section'),
        issue('missing_page', 'slides.page_text'),
        issue('wrong_language'),
        issue('missing_image'),
        issue('low_page_coverage'),
        issue('unordered_timestamps', 'recording.transcript'),
      ],
      chaptered: true,
      query: '?changed=slides,media',
    },
  ])('opens regeneration with "$query" using the full report', async ({ issues, chaptered, query }) => {
    render(notice({ ...report, report_id: 'route', issues }, chaptered))
    await userEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    expect(screen.getByRole('status').textContent).toBe('/notes/note%201/regenerate' + query)
  })

  it('remembers the dismissed report across visits and shows a new report for the same note', async () => {
    const first = render(notice(report))
    expect(screen.getByRole('region', { name: 'This note has 1 item to review.' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    first.unmount()
    sessionStorage.clear()
    const next = render(notice(report))
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    next.rerender(notice({ ...report, report_id: 'second' }))
    expect(screen.getByRole('region')).toBeInTheDocument()
    next.rerender(notice(null))
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it('keeps a dismissal across remounts when browser storage is disabled', async () => {
    const blocked = () => {
      throw new DOMException('Blocked', 'SecurityError')
    }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked)
    const current = notice({ ...report, report_id: 'blocked' })
    const first = render(current)
    await userEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
    first.unmount()
    render(current)
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })

  it.each([undefined, null, { ...report, report_id: 'empty', issues: [] }])('hides an empty report (%j)', (acceptance) => {
    render(notice(acceptance))
    expect(screen.queryByRole('region')).not.toBeInTheDocument()
  })
})

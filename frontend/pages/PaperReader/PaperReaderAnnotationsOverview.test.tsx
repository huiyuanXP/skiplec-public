import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaperReaderSelectionAnnotation } from '../../lib/paperReaderLensWorkspace'
import { PaperReaderAnnotationsOverview } from './PaperReaderAnnotationsOverview'

const listPaperReaderAnnotations = vi.hoisted(() => vi.fn())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('../../services/api', () => ({
  API_BASE_URL: '/api',
  authFetch: vi.fn(),
  apiService: { listPaperReaderAnnotations },
}))

const UNSAVED_NOTICE = 'Some annotations are not saved yet, so nothing was exported. Retry saving, then export again.'
const READ_FAILED_NOTICE = 'Could not read the saved annotations, so nothing was exported. Please try again.'

function annotation(id: string, overrides: Partial<PaperReaderSelectionAnnotation>): PaperReaderSelectionAnnotation {
  return {
    id,
    anchor: {
      start: { blockId: 'p1-b1', part: 'source', offset: 0, text: 'quote' },
      end: { blockId: 'p1-b1', part: 'source', offset: 5, text: 'quote' },
    },
    blockIds: ['p1-b1'],
    selectedText: `quote ${id}`,
    selectedHtml: `<p>quote ${id}</p>`,
    noteText: `note ${id}`,
    createdAt: 1,
    ...overrides,
  }
}

function overviewWith(label: string) {
  return {
    papers: [
      {
        task_id: 'paper-1',
        title: 'Paper A',
        annotations: [annotation(label, { selectedText: `quote ${label}`, noteText: `note ${label}` })],
        notes: {},
      },
    ],
  }
}

const exportedBlobs: Blob[] = []

function readBlobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

beforeEach(() => {
  exportedBlobs.length = 0
  listPaperReaderAnnotations.mockReset()
  let objectUrlIndex = 0
  const NativeURL = URL
  vi.stubGlobal(
    'URL',
    class TestURL extends NativeURL {
      static createObjectURL = (blob: Blob): string => {
        exportedBlobs.push(blob)
        return `blob:overview-${++objectUrlIndex}`
      }
      static revokeObjectURL = (): void => undefined
    },
  )
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('PaperReaderAnnotationsOverview', () => {
  it('uses each paragraph’s language in the quote, selection note and block note', async () => {
    const text = '请解释骨字。\n人体の骨格構造と関節運動'
    listPaperReaderAnnotations.mockResolvedValue({
      papers: [
        {
          task_id: 'paper-1',
          title: 'Paper A',
          annotations: [annotation('valid', { selectedText: text, noteText: text })],
          notes: { 'p1-b1': text },
        },
      ],
    })
    render(<PaperReaderAnnotationsOverview saveEdits={async () => true} onOpen={vi.fn()} />)

    const paragraphs = await screen.findAllByText('请解释骨字。')
    expect(paragraphs).toHaveLength(3)
    for (const paragraph of paragraphs) {
      expect(paragraph).toHaveAttribute('lang', 'zh-CN')
      expect(paragraph.parentElement).toHaveAttribute('lang', 'ja')
      expect(paragraph.parentElement?.textContent).toBe(text)
    }
  })

  it('labels a lost annotation and opens its paper without a block', async () => {
    listPaperReaderAnnotations.mockResolvedValue({
      papers: [
        {
          task_id: 'paper-1',
          title: 'Paper A',
          annotations: [annotation('lost', { anchor: null }), annotation('valid', {})],
          notes: {},
        },
      ],
    })
    const onOpen = vi.fn()
    render(<PaperReaderAnnotationsOverview saveEdits={async () => true} onOpen={onOpen} />)

    const [lost, valid] = await screen.findAllByRole('listitem')
    expect(within(lost).getByText('Position lost')).toBeInTheDocument()
    expect(within(lost).getByText('quote lost')).toBeInTheDocument()
    expect(within(lost).getByText('note lost')).toBeInTheDocument()
    fireEvent.click(within(lost).getByRole('button', { name: 'Open in paper Paper A' }))
    expect(onOpen).toHaveBeenLastCalledWith('paper-1', null)

    expect(within(valid).queryByText('Position lost')).not.toBeInTheDocument()
    fireEvent.click(within(valid).getByRole('button', { name: 'Open in paper Paper A' }))
    expect(onOpen).toHaveBeenLastCalledWith('paper-1', 'p1-b1')
  })

  it('exports the freshly saved annotations of all papers', async () => {
    listPaperReaderAnnotations.mockResolvedValueOnce(overviewWith('OLD')).mockResolvedValue(overviewWith('NEW'))
    const saveEdits = vi.fn().mockResolvedValue(true)
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))

    await waitFor(() => expect(exportedBlobs).toHaveLength(1))
    const markdown = await readBlobText(exportedBlobs[0])
    expect(markdown).toContain('quote NEW')
    expect(markdown).not.toContain('quote OLD')
    expect(await screen.findByText('quote NEW')).toBeInTheDocument()
    expect(screen.queryByText('quote OLD')).not.toBeInTheDocument()
    expect(saveEdits).toHaveBeenLastCalledWith()
  })

  it('exports one paper after saving that paper and reads the fresh list', async () => {
    listPaperReaderAnnotations.mockResolvedValueOnce(overviewWith('OLD')).mockResolvedValue(overviewWith('NEW'))
    const saveEdits = vi.fn(async (taskId?: string) => taskId === 'paper-1')
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export Markdown Paper A' }))

    await waitFor(() => expect(exportedBlobs).toHaveLength(1))
    const markdown = await readBlobText(exportedBlobs[0])
    expect(markdown).toContain('quote NEW')
    expect(markdown).not.toContain('quote OLD')
    expect(saveEdits).toHaveBeenLastCalledWith('paper-1')
    expect(await screen.findByText('quote NEW')).toBeInTheDocument()
  })

  it('keeps the list and exports nothing while edits are unsaved, then exports once saved', async () => {
    listPaperReaderAnnotations.mockResolvedValueOnce(overviewWith('OLD')).mockResolvedValue(overviewWith('NEW'))
    const saveEdits = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValue(true)
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(UNSAVED_NOTICE)
    expect(exportedBlobs).toHaveLength(0)
    expect(screen.getByText('quote OLD')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))

    await waitFor(() => expect(exportedBlobs).toHaveLength(1))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(await screen.findByText('quote NEW')).toBeInTheDocument()
  })

  it('clears an earlier export notice when the list refreshes', async () => {
    listPaperReaderAnnotations.mockResolvedValue(overviewWith('OLD'))
    const saveEdits = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(UNSAVED_NOTICE)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh annotations' }))

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(listPaperReaderAnnotations).toHaveBeenCalledTimes(2)
  })

  it('exports nothing and keeps the list when the fresh annotations fail to load', async () => {
    listPaperReaderAnnotations
      .mockResolvedValueOnce(overviewWith('OLD'))
      .mockRejectedValueOnce(new Error('offline'))
    render(<PaperReaderAnnotationsOverview saveEdits={async () => true} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(READ_FAILED_NOTICE)
    expect(exportedBlobs).toHaveLength(0)
    expect(screen.getByText('quote OLD')).toBeInTheDocument()
  })

  it('exports nothing when saving edits throws', async () => {
    listPaperReaderAnnotations.mockResolvedValue(overviewWith('OLD'))
    const saveEdits = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('offline'))
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export all (Markdown)' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(READ_FAILED_NOTICE)
    expect(exportedBlobs).toHaveLength(0)
  })

  it('disables both export buttons while exporting so a double click downloads once', async () => {
    listPaperReaderAnnotations.mockResolvedValueOnce(overviewWith('OLD')).mockResolvedValue(overviewWith('NEW'))
    let resolveSave: (saved: boolean) => void = () => undefined
    const saveEdits = vi.fn().mockResolvedValueOnce(true).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (resolveSave = resolve)),
    )
    render(<PaperReaderAnnotationsOverview saveEdits={saveEdits} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    const exportAll = screen.getByRole('button', { name: 'Export all (Markdown)' })
    const exportOne = screen.getByRole('button', { name: 'Export Markdown Paper A' })
    fireEvent.click(exportAll)
    await waitFor(() => expect(exportAll).toBeDisabled())
    expect(exportOne).toBeDisabled()

    fireEvent.click(exportAll)
    fireEvent.click(exportOne)
    resolveSave(true)

    await waitFor(() => expect(exportedBlobs).toHaveLength(1))
    expect(listPaperReaderAnnotations).toHaveBeenCalledTimes(2)
    expect(exportAll).toBeEnabled()
    expect(exportOne).toBeEnabled()
  })

  it('updates the list without downloading when the paper has no annotations left', async () => {
    listPaperReaderAnnotations.mockResolvedValueOnce(overviewWith('OLD')).mockResolvedValue({ papers: [] })
    render(<PaperReaderAnnotationsOverview saveEdits={async () => true} onOpen={vi.fn()} />)
    await screen.findByText('quote OLD')

    fireEvent.click(screen.getByRole('button', { name: 'Export Markdown Paper A' }))

    expect(await screen.findByText('No annotations in any paper yet.')).toBeInTheDocument()
    expect(exportedBlobs).toHaveLength(0)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

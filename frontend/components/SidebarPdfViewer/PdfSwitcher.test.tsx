import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { PdfSwitcher, PdfEntry } from './PdfSwitcher'

function makePdf(i: number): PdfEntry {
  return { hash: `hash-${i}`, originalName: `file-${i}.pdf`, pages: i + 1 }
}

describe('PdfSwitcher', () => {
  describe('with 0 or 1 PDF', () => {
    it('renders nothing for empty list', () => {
      const { container } = render(
        <PdfSwitcher pdfs={[]} activeHash="" onSelect={vi.fn()} />,
      )
      expect(container.firstChild).toBeNull()
    })

    it('renders nothing for a single PDF', () => {
      const { container } = render(
        <PdfSwitcher pdfs={[makePdf(0)]} activeHash="hash-0" onSelect={vi.fn()} />,
      )
      expect(container.firstChild).toBeNull()
    })
  })

  describe('pill tabs (2-4 PDFs)', () => {
    it('renders a pill button for each PDF', () => {
      const pdfs = [makePdf(0), makePdf(1), makePdf(2)]
      render(<PdfSwitcher pdfs={pdfs} activeHash="hash-0" onSelect={vi.fn()} />)

      pdfs.forEach((pdf) => {
        expect(screen.getByTitle(pdf.originalName)).toBeInTheDocument()
      })
    })

    it('applies active style to the selected PDF', () => {
      const pdfs = [makePdf(0), makePdf(1)]
      render(<PdfSwitcher pdfs={pdfs} activeHash="hash-1" onSelect={vi.fn()} />)

      const activeBtn = screen.getByTitle('file-1.pdf')
      expect(activeBtn.className).toContain('bg-foreground')
    })

    it('calls onSelect with the clicked hash', () => {
      const pdfs = [makePdf(0), makePdf(1)]
      const onSelect = vi.fn()
      render(<PdfSwitcher pdfs={pdfs} activeHash="hash-0" onSelect={onSelect} />)

      fireEvent.click(screen.getByTitle('file-1.pdf'))
      expect(onSelect).toHaveBeenCalledWith('hash-1')
    })

    it('truncates long filenames in pill labels', () => {
      const longName = 'a'.repeat(30) + '.pdf'
      const pdfs: PdfEntry[] = [
        { hash: 'h0', originalName: 'short.pdf', pages: 1 },
        { hash: 'h1', originalName: longName, pages: 2 },
      ]
      render(<PdfSwitcher pdfs={pdfs} activeHash="h0" onSelect={vi.fn()} />)

      const btn = screen.getByTitle(longName)
      // Button text should be truncated (shorter than the full name)
      expect(btn.textContent!.length).toBeLessThan(longName.length)
      expect(btn.textContent).toContain('...')
    })
  })

  describe('dropdown (5+ PDFs)', () => {
    const manyPdfs = Array.from({ length: 6 }, (_, i) => makePdf(i))

    it('renders a dropdown trigger button instead of pills', () => {
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-0" onSelect={vi.fn()} />)

      // No individual title attributes — should show a single trigger
      expect(screen.queryByTitle('file-0.pdf')).toBeNull()
      expect(screen.getByRole('button')).toBeInTheDocument()
    })

    it('dropdown is closed by default', () => {
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-0" onSelect={vi.fn()} />)

      // None of the file names visible in list items
      expect(screen.queryByText('file-1.pdf')).toBeNull()
    })

    it('opens dropdown on trigger click', () => {
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-0" onSelect={vi.fn()} />)

      fireEvent.click(screen.getByRole('button'))

      // After opening, all file names should appear in the dropdown list
      // file-0 appears in both trigger and list, so skip it — just check the others
      const otherPdfs = manyPdfs.slice(1)
      otherPdfs.forEach((pdf) => {
        expect(screen.getByText(pdf.originalName)).toBeInTheDocument()
      })
    })

    it('calls onSelect and closes dropdown when item clicked', () => {
      const onSelect = vi.fn()
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-0" onSelect={onSelect} />)

      fireEvent.click(screen.getByRole('button'))
      fireEvent.click(screen.getByText('file-2.pdf'))

      expect(onSelect).toHaveBeenCalledWith('hash-2')
      // Dropdown should close — items no longer visible
      expect(screen.queryByText('file-2.pdf')).toBeNull()
    })

    it('closes dropdown when backdrop is clicked', () => {
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-0" onSelect={vi.fn()} />)

      fireEvent.click(screen.getByRole('button'))
      // The fixed inset-0 backdrop is the element behind the dropdown
      // It's the first child of fixed position container rendered after trigger
      const backdrop = document.querySelector('.fixed.inset-0.z-10') as Element
      fireEvent.click(backdrop)

      expect(screen.queryByText('file-1.pdf')).toBeNull()
    })

    it('shows the active PDF name in the trigger', () => {
      render(<PdfSwitcher pdfs={manyPdfs} activeHash="hash-3" onSelect={vi.fn()} />)

      const trigger = screen.getByRole('button')
      // The active PDF name (possibly truncated) should appear in trigger text
      expect(trigger.textContent).toContain('file-3')
    })
  })
})

describe('truncateFilename (via pill rendering)', () => {
  it('does not truncate filenames within 20 chars', () => {
    const pdfs: PdfEntry[] = [
      { hash: 'h0', originalName: 'short.pdf', pages: 1 },
      { hash: 'h1', originalName: 'exactly20chars12.pdf', pages: 1 },
    ]
    render(<PdfSwitcher pdfs={pdfs} activeHash="h0" onSelect={vi.fn()} />)

    const btn = screen.getByTitle('exactly20chars12.pdf')
    expect(btn.textContent).toBe('exactly20chars12.pdf')
  })

  it('preserves extension when truncating', () => {
    const name = 'this-is-a-very-long-filename.pdf'
    const pdfs: PdfEntry[] = [
      { hash: 'h0', originalName: 'a.pdf', pages: 1 },
      { hash: 'h1', originalName: name, pages: 1 },
    ]
    render(<PdfSwitcher pdfs={pdfs} activeHash="h0" onSelect={vi.fn()} />)

    const btn = screen.getByTitle(name)
    expect(btn.textContent).toMatch(/\.pdf$/)
  })
})

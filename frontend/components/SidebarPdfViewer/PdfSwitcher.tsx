import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { controlChip } from '@/components/ui/controls'
import { cn } from '../../lib/utils'
import { contentLabel } from '@/lib/contentLabel'

export interface PdfEntry {
  hash: string
  originalName: string
  hashName?: string
  pages: number
  aliases?: string[]
}

interface PdfSwitcherProps {
  pdfs: PdfEntry[]
  activeHash: string
  onSelect: (hash: string) => void
}

const PILL_THRESHOLD = 5

/**
 * PdfSwitcher — tab/dropdown for switching between multiple PDFs.
 *
 * - 0-1 PDF: renders nothing
 * - 2-4 PDFs: horizontal pill tabs
 * - 5+ PDFs: compact dropdown
 */
export function PdfSwitcher({ pdfs, activeHash, onSelect }: PdfSwitcherProps): JSX.Element | null {
  const [dropdownOpen, setDropdownOpen] = useState(false)

  if (pdfs.length <= 1) return null

  if (pdfs.length < PILL_THRESHOLD) {
    return (
      <div className="flex items-center gap-1 px-2 py-1.5 overflow-x-auto shrink-0">
        {pdfs.map((pdf) => (
          <button
            {...contentLabel(pdf.originalName)}
            key={pdf.hash}
            onClick={() => onSelect(pdf.hash)}
            title={pdf.originalName}
            className={cn(
              controlChip,
              'font-sans h-7 whitespace-nowrap px-3',
              pdf.hash === activeHash &&
                'bg-foreground text-background ring-foreground hover:bg-foreground hover:text-background',
            )}
          >
            {truncateFilename(pdf.originalName)}
          </button>
        ))}
      </div>
    )
  }

  const activePdf = pdfs.find((p) => p.hash === activeHash) ?? pdfs[0]

  return (
    <div className="relative px-2 py-1.5 shrink-0">
      {dropdownOpen && <div role="presentation" className="fixed inset-0 z-10" onClick={() => setDropdownOpen(false)} />}
      <button
        type="button"
        onClick={() => setDropdownOpen((v) => !v)}
        className={cn(controlChip, 'h-8 w-full justify-between px-3')}
        aria-expanded={dropdownOpen}
      >
        <span {...contentLabel(activePdf.originalName)} className="truncate">
          {truncateFilename(activePdf.originalName)}
        </span>
        <ChevronDown className="ml-2 size-3 shrink-0 text-muted-foreground" />
      </button>

      {dropdownOpen && (
        <div
          className="absolute bottom-full left-2 right-2 z-20 mb-1 overflow-hidden rounded-xl bg-popover
                        text-popover-foreground shadow-lg ring-1 ring-border"
        >
          <ul className="py-1 max-h-48 overflow-y-auto">
            {pdfs.map((pdf) => (
              <li key={pdf.hash}>
                <button
                  {...contentLabel(pdf.originalName)}
                  className={cn(
                    'font-sans block w-full px-3 py-1.5 text-left text-xs transition-colors hover:bg-foreground/[0.06] hover:text-foreground',
                    pdf.hash === activeHash ? 'bg-foreground/10 text-foreground' : 'text-muted-foreground',
                  )}
                  onClick={() => {
                    onSelect(pdf.hash)
                    setDropdownOpen(false)
                  }}
                >
                  {pdf.originalName}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function truncateFilename(name: string, maxLen = 20): string {
  if (name.length <= maxLen) return name
  const ext = name.lastIndexOf('.')
  if (ext > 0 && name.length - ext <= 5) {
    return `${name.slice(0, maxLen - 4 - (name.length - ext))}...${name.slice(ext)}`
  }
  return `${name.slice(0, maxLen - 3)}...`
}

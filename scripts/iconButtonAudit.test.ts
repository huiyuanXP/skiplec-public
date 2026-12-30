import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { auditIconButtons, describeFindings } from './iconButtonAudit'

/** Vitest runs from the repository root. */
const root = path.resolve(process.cwd())

const LOCALES = {
  'frontend/public/locales/en/translation.json': JSON.stringify({ Close: 'Close', Search: 'Search' }),
  'frontend/public/locales/zh/translation.json': JSON.stringify({ Close: '关闭', Search: '搜索' }),
}

/** Write a small tree with the two locale files and the given `.tsx` sources. */
function fixture(files: Record<string, string>): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiplec-icon-audit-'))
  for (const [name, content] of Object.entries({ ...LOCALES, ...files })) {
    const full = path.join(dir, name)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

function findings(source: string): string {
  const { dir, cleanup } = fixture({ 'frontend/Sample.tsx': source })
  try {
    return describeFindings(auditIconButtons(dir))
  } finally {
    cleanup()
  }
}

const I18N = "import { useTranslation } from 'react-i18next'\n"

describe('icon-only controls', () => {
  it('carry an aria-label and a Tooltip, and no native title', () => {
    const result = auditIconButtons(root)
    // A scanner that silently finds nothing must fail instead of passing.
    expect(result.scannedFiles).toBeGreaterThan(100)
    expect(result.controls.length).toBeGreaterThan(100)
    expect(describeFindings(result)).toBe('')
  })

  it('ignore an aria-hidden pointer proxy button', () => {
    expect(
      findings(`export const A = ({ onExpand }: { onExpand: () => void }) => (
  <div className="relative">
    <button type="button" aria-hidden="true" tabIndex={-1} onClick={onExpand} className="absolute inset-0" />
  </div>
)
`),
    ).toBe('')
  })

  it('accept a translated label inside a Tooltip next to the control', () => {
    expect(
      findings(`${I18N}import { X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
export const A = () => <Tooltip><button type="button" aria-label={t('Close')}><X /></button></Tooltip>
`),
    ).toBe('')
  })

  it('reject a control whose Tooltip wraps another element', () => {
    const report = findings(`${I18N}import { X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
export const A = () => <Tooltip><div className="flex"><button type="button" aria-label={t('Close')}><X /></button></div></Tooltip>
`)
    expect(report).toContain('Icon-only controls whose Tooltip is not their parent (1)')
    expect(report).toContain('frontend/Sample.tsx:4')
    expect(report).toContain('Make <Tooltip> the direct parent of the control')
  })

  it('reject a Button from the shared ui module without a Tooltip', () => {
    const report = findings(`${I18N}import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
export const A = () => <Button aria-label={t('Close')}><X /></Button>
`)
    expect(report).toContain('Icon-only controls without a Tooltip (1)')
    expect(report).toContain('frontend/Sample.tsx:4  Button')
  })

  it('count a Button from the shared ui module inside a Tooltip as covered', () => {
    expect(
      findings(`${I18N}import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/Tooltip'
export const A = () => <Tooltip><Button aria-label={t('Close')}><X /></Button></Tooltip>
`),
    ).toBe('')
  })

  it('reject a literal aria-label in a file that translates its text', () => {
    const report = findings(`${I18N}import { X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
export const A = () => <Tooltip><button type="button" aria-label="Close"><X /></button></Tooltip>
`)
    expect(report).toContain('Icon-only controls whose aria-label is a literal string (1)')
    expect(report).toContain("Use the translation key: aria-label={t('…')}")
  })

  it('reject a clickable div without a role', () => {
    const report = findings(`export const A = () => <div onClick={() => undefined}><span /></div>
`)
    expect(report).toContain('Clickable div or span without a role (1)')
    expect(report).toContain('frontend/Sample.tsx:1  div')
    expect(report).toContain('Use <button> for a control')
  })

  it('reject a native title that explains a text button', () => {
    const report = findings(`export const A = () => (
  <button type="button" title="Purchase tokens">
    12
  </button>
)
`)
    expect(report).toContain('Clickable controls whose native title differs from their text (1)')
    expect(report).toContain('frontend/Sample.tsx:2  button')
    expect(report).toContain('wrap the control in <Tooltip hint={…}>')
  })

  it('reject a native title that only appears inside a different text expression', () => {
    const report = findings(`export const A = ({ name, username }: { name: string; username: string }) => (
  <button type="button" title={name}>
    <span>{username}</span>
  </button>
)
`)
    expect(report).toContain('Clickable controls whose native title differs from their text (1)')
    expect(report).toContain('frontend/Sample.tsx:2  button')
  })

  it('accept a native title that repeats a truncated label', () => {
    expect(
      findings(`export const A = ({ name }: { name: string }) => (
  <button type="button" title={name}>
    <span>{name}</span>
  </button>
)
export const B = ({ name }: { name: string }) => (
  <button type="button" title={name}>
    <span>{truncate(name)}</span>
  </button>
)
`),
    ).toBe('')
  })

  it('reject a drag handle that spreads dnd attributes without a name or Tooltip', () => {
    const report = findings(`import { X } from 'lucide-react'
export const A = ({ attributes }: { attributes: Record<string, unknown> }) => (
  <span {...attributes}><X /></span>
)
`)
    expect(report).toContain('Icon-only controls without an accessible name (1)')
    expect(report).toContain('frontend/Sample.tsx:3  span[spread=attributes]')
    expect(report).toContain('Icon-only controls without a Tooltip (1)')
    expect(report).toContain('Wrap the control in <Tooltip shortcut?={…}>')
  })

  it('accept a drag handle that spreads dnd attributes inside a Tooltip', () => {
    expect(
      findings(`${I18N}import { X } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
export const A = ({ attributes }: { attributes: Record<string, unknown> }) => (
  <Tooltip><span {...attributes} aria-label={t('Close')}><X /></span></Tooltip>
)
`),
    ).toBe('')
  })

  it('reject a clickable presentation div that renders its own text', () => {
    const report = findings(`export const A = () => (
  <div role="presentation" onClick={() => undefined}>Close</div>
)
`)
    expect(report).toContain('Clickable div or span with role="presentation" (1)')
    expect(report).toContain('frontend/Sample.tsx:2  div[role=presentation]')
    expect(report).toContain('Use <button> for a control')
  })

  it('reject a clickable presentation span styled as a pointer target', () => {
    const report = findings(`export const A = () => (
  <span role="presentation" onClick={() => undefined} className="cursor-pointer"><span /></span>
)
`)
    expect(report).toContain('Clickable div or span with role="presentation" (1)')
    expect(report).toContain('frontend/Sample.tsx:2  span[role=presentation]')
  })

  it('accept a presentation wrapper that delegates clicks to child controls', () => {
    expect(
      findings(`export const A = () => (
  <div role="presentation" onClick={() => undefined}>
    <div role="dialog">Dialog content</div>
  </div>
)
export const B = () => <div aria-hidden="true" onClick={() => undefined} />
`),
    ).toBe('')
  })
})

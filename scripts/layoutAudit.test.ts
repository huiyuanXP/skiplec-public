import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { auditLayout, describeLayoutFindings } from './layoutAudit'

/** Vitest runs from the repository root. */
const root = path.resolve(process.cwd())

function fixture(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiplec-layout-audit-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(dir, name)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    return auditLayout(dir, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('layout rules', () => {
  it('pass the repository with only the documented existing violations', () => {
    const result = auditLayout(root)
    expect(result.scannedFiles).toBeGreaterThan(100)
    expect(result.panelContributions).toBeGreaterThan(5)
    expect(describeLayoutFindings(result)).toBe('')
    expect(result.findings).toEqual([])
    expect(result.staleExceptions).toEqual([])
    expect(result.known.length).toBeGreaterThan(0)
  })

  it('rejects the menu used before the shared Menu component', () => {
    const result = fixture({
      'frontend/components/NoteActionsMenu.tsx': `export const A = ({ isOpen }: { isOpen: boolean }) =>
  isOpen ? <div role="menu" aria-label="Note actions"><button role="menuitem">Move</button></div> : null
`,
    })
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      rule: 'menu',
      file: 'frontend/components/NoteActionsMenu.tsx',
      line: 2,
    })
    expect(describeLayoutFindings(result)).toContain('components/ui/Menu.tsx')
  })

  it('rejects a menu role written as an expression', () => {
    const result = fixture({
      'plugins/example/view.tsx': `export const A = () => <div role={'menu'}><span /></div>
`,
    })
    expect(result.findings.map((finding) => finding.rule)).toEqual(['menu'])
  })

  it('allows menu roles inside Menu.tsx and plain menu separators without a value', () => {
    const result = fixture({
      'frontend/components/ui/Menu.tsx': `export const A = () => (
  <div role="menu">
    <div role="separator" className="mx-3 my-1 border-t" />
  </div>
)
`,
    })
    expect(result.findings).toEqual([])
  })

  it('rejects the old inline split handle in Workbench.tsx', () => {
    const result = fixture({
      'frontend/components/Workbench/Workbench.tsx': `export const SplitHandle = ({ share, min, max }: { share: number; min: number; max: number }) => (
  <div
    role="separator"
    tabIndex={0}
    aria-orientation="horizontal"
    aria-label="Resize"
    aria-valuenow={Math.round(share * 100)}
    aria-valuemin={min}
    aria-valuemax={max}
  />
)
`,
    })
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      rule: 'divider',
      file: 'frontend/components/Workbench/Workbench.tsx',
      line: 2,
    })
    expect(describeLayoutFindings(result)).toContain('components/ui/Divider.tsx')
  })

  it('allows the resizable separator only in Divider.tsx', () => {
    const result = fixture({
      'frontend/components/ui/Divider.tsx': `export const Divider = () => <div role="separator" aria-valuenow={50} />
`,
    })
    expect(result.findings).toEqual([])
  })

  const panel = (id: string, component: string) => `import { lazyComponent } from '../lazyComponent'
export const panel = {
  id: '${id}',
  ownHeader: true,
  component: lazyComponent(() => import('${component}')),
}
`

  it('rejects an ownHeader panel whose component does not render PanelHeader', () => {
    const result = fixture({
      'frontend/platform/lazyComponent.ts': 'export const lazyComponent = (load: unknown) => load\n',
      'frontend/platform/plugins/panels.tsx': panel('example', '../panels/ExamplePanel'),
      'frontend/platform/panels/ExamplePanel.tsx': `export default function ExamplePanel() {
  return (
    <div data-panel-handle="" className="flex h-11 items-center border-b border-border bg-card px-3">
      Example
    </div>
  )
}
`,
    })
    expect(result.panelContributions).toBe(1)
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      rule: 'panelHeader',
      file: 'frontend/platform/plugins/panels.tsx',
      detail: 'example',
    })
    expect(result.findings[0].message).toContain('frontend/platform/panels/ExamplePanel.tsx')
  })

  it('accepts an ownHeader panel that reaches PanelHeader directly or through its imports', () => {
    const result = fixture({
      'frontend/platform/lazyComponent.ts': 'export const lazyComponent = (load: unknown) => load\n',
      'frontend/platform/plugins/panels.tsx': `import { lazyComponent } from '../lazyComponent'
export const panels = [
  { id: 'direct', ownHeader: true, component: lazyComponent(() => import('../panels/DirectPanel')) },
  { id: 'indirect', ownHeader: true, component: lazyComponent(() => import('../panels/IndirectPanel')) },
]
`,
      'frontend/platform/panels/DirectPanel.tsx': `import { PanelHeader } from '@/components/Workbench/PanelHeader'
export default function DirectPanel() {
  return <PanelHeader>Direct</PanelHeader>
}
`,
      'frontend/platform/panels/IndirectPanel.tsx': `import { TitleRow } from './TitleRow'
export default function IndirectPanel() {
  return <div><TitleRow /></div>
}
`,
      'frontend/platform/panels/TitleRow.tsx': `import { PanelHeader } from '@/components/Workbench/PanelHeader'
export function TitleRow() {
  return <PanelHeader>Indirect</PanelHeader>
}
`,
    })
    expect(result.panelContributions).toBe(2)
    expect(result.findings).toEqual([])
  })

  it('rejects the panel first row used before PanelHeader in SidebarPdfViewer', () => {
    const result = fixture({
      'frontend/platform/lazyComponent.ts': 'export const lazyComponent = (load: unknown) => load\n',
      'frontend/platform/plugins/panels.tsx': panel('pdf', '../panels/PdfPanel'),
      'frontend/platform/panels/PdfPanel.tsx': `import { PdfViewer } from './PdfViewer'
export default function PdfPanel() {
  return <PdfViewer />
}
`,
      'frontend/platform/panels/PdfViewer.tsx': `export function PdfViewer() {
  return (
    <div className="sidebar-pdf-viewer flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {/* Custom page navigation bar */}
      <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-border bg-card px-2 py-1.5">
        <div className="flex shrink-0 items-center gap-2" />
      </div>
    </div>
  )
}
`,
    })
    expect(result.findings.map((finding) => finding.rule)).toEqual(['panelHeader'])
  })
})

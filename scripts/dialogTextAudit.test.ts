import { describe, expect, it } from 'vitest'
import { auditDialogSource, auditDialogText } from './dialogTextAudit'

const keys = new Set(['Close', 'Delete permanently', 'Count_one', 'Count_other', 'Files_other'])

function findings(source: string) {
  return auditDialogSource('frontend/Sample.tsx', source, keys).findings
}

describe('dialog text', () => {
  it('localizes frontend and plugin dialogs', () => {
    const result = auditDialogText(process.cwd())
    expect(result.dialogs).toBeGreaterThan(30)
    expect(result.findings).toEqual([])
  })

  it.each(['dialog', 'ModalFrame', 'MapDialog', 'div role="dialog"', "div role={'alertdialog'}"])(
    'checks the root and descendants of <%s> only',
    (opening) => {
      const tag = opening.split(' ')[0]
      const source = `<><span title="Outside">Outside</span>
        <${opening} aria-label="Settings">
          <><button>Close</button></>
        </${tag}>
        <span>Outside</span></>`
      expect(findings(source)).toEqual([
        'frontend/Sample.tsx:2  Use t() for dialog text: Settings',
        'frontend/Sample.tsx:3  Use t() for dialog text: Close',
      ])
    },
  )

  it.each(['window.', 'globalThis.', ''])('checks the first argument of %sprompt, confirm and alert', (prefix) => {
    const source = `${prefix}prompt('Enter name', 'Example')
      ${prefix}confirm(mode === 'edit' ? 'Save changes?' : 'Discard changes?')
      ${prefix}alert('Done')`
    expect(auditDialogSource('frontend/Sample.tsx', source, keys)).toEqual({
      dialogs: 3,
      findings: [
        'frontend/Sample.tsx:1  Use t() for dialog text: Enter name',
        'frontend/Sample.tsx:2  Use t() for dialog text: Save changes?',
        'frontend/Sample.tsx:2  Use t() for dialog text: Discard changes?',
        'frontend/Sample.tsx:3  Use t() for dialog text: Done',
      ],
    })
  })

  it('checks native dialog translations and allows URL', () => {
    expect(findings(`window.prompt('URL', 'Example')
      confirm(t('Delete permanently'))
      globalThis.alert(t('Missing'))`)).toEqual(['frontend/Sample.tsx:3  Missing zh translation: Missing'])
  })

  it('distinguishes browser dialogs from local bindings and unrelated methods', () => {
    const source = `import { prompt } from './helpers'
      function Panel(alert, window, globalThis) {
        function confirm() {}
        confirm('Local')
        alert('Local')
        prompt('Local')
        modal.confirm('Local')
        window.prompt('Local')
        globalThis.alert('Local')
      }
      alert('Global')`
    expect(auditDialogSource('frontend/Sample.tsx', source, keys)).toEqual({
      dialogs: 1,
      findings: ['frontend/Sample.tsx:11  Use t() for dialog text: Global'],
    })
  })

  it('checks text branches, interpolations and props including JSX in the footer', () => {
    const source = `<ModalFrame title={mode === 'view' ? 'Read' : ('Edit')} footer={<button>Cancel</button>}>
      <input placeholder={query || 'Search'} />
      <img alt={name ?? 'Preview'} />
      <Field label={\`Source \${id}\`} description="Choose one" hint={enabled && 'Optional'} />
      {busy ? 'Saving' : t('Close')}
      {\`\${name} \${ok ? t('Close') : 'Retry'} now\`}
    </ModalFrame>`
    expect(findings(source).map((line) => line.split(': ').pop())).toEqual([
      'Read', 'Edit', 'Cancel', 'Search', 'Preview', 'Source', 'Choose one', 'Optional', 'Saving', 'Retry', 'now',
    ])
  })

  it('checks keys throughout dialog files and recognizes plural forms', () => {
    const source = `const label = i18n.t('Not translated')
      const view = <dialog>{t('Count')}{t('Files')}{t(\`Another key\`)}{t(dynamic)}</dialog>`
    expect(findings(source)).toEqual([
      'frontend/Sample.tsx:1  Missing zh translation: Not translated',
      'frontend/Sample.tsx:2  Missing zh translation: Another key',
    ])
    expect(findings("const other = <span>{t('Not translated')}</span>")).toEqual([])
  })

  it('requires dictionary entries for props translated by their receiver', () => {
    expect(findings('<DeleteConfirmDialog description="Delete permanently" />')).toEqual([])
    expect(findings('<DeleteConfirmDialog description="Missing" />')).toEqual([
      'frontend/Sample.tsx:1  Missing zh translation: Missing',
    ])
    expect(findings('<dialog><Other description="Delete permanently" /></dialog>')).toHaveLength(1)
  })

  it('allows technical names, filenames and shortcuts while catching adjacent words', () => {
    expect(findings(`<dialog><span>PDF + index.html + readme.md</span>
      <kbd>Esc</kbd><span>MinerU JSON</span><button aria-label={t('Close')}>关闭</button>
      <span>Download PDF</span></dialog>`)).toEqual(['frontend/Sample.tsx:3  Use t() for dialog text: Download PDF'])
  })
})

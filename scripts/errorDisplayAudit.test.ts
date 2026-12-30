import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { auditErrorDisplay, describeErrorFindings } from './errorDisplayAudit'

const root = path.resolve(process.cwd())
const sample = 'frontend/Sample.tsx'

function fixture(files: Record<string, string>, exceptions?: Parameters<typeof auditErrorDisplay>[1]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skiplec-error-audit-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const full = path.join(dir, name)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content)
    }
    return auditErrorDisplay(dir, exceptions)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function findings(source: string) {
  return fixture({ [sample]: source }).findings
}

describe('error display', () => {
  it('localizes backend errors in the repository', () => {
    const result = auditErrorDisplay(root)
    expect(result.scannedFiles).toBeGreaterThan(100)
    expect(describeErrorFindings(result)).toBe('')
  })

  it('scans frontend and plugin TypeScript, skipping tests, generated code and offline export', () => {
    const code = 'alert(error)'
    const result = fixture({
      'frontend/view.tsx': code,
      'plugins/example/index.ts': code,
      'plugins/example/view.tsx': code,
      'frontend/offline/index.ts': code,
      'frontend/node_modules/lib/index.ts': code,
      'frontend/view.test.tsx': code,
      'plugins/example/index.spec.ts': code,
      'plugins/example/dist/index.ts': code,
      'frontend/test/setup.ts': code,
      'frontend/view.js': code,
      'other/index.ts': code,
    })
    expect(result.scannedFiles).toBe(3)
    expect(result.findings.map((item) => item.file)).toEqual([
      'frontend/view.tsx',
      'plugins/example/index.ts',
      'plugins/example/view.tsx',
    ])
  })

  it.each([
    'error',
    'err',
    'failure',
    'errorMessage',
    'saveFailure',
    'lastErrorMessage',
    'x.error',
    'x.errorMessage',
    'document.parseError',
    'data?.uploadFailure?.detail',
    'state.message',
    'run.message',
    'status.message',
    'notification.message',
    'saveStatus.message',
    'captureError(e)',
    'describeApiError(e)',
    'clientErrorMessage(e)',
    'toMessage(e)',
    'String(error)',
    "error ?? 'fallback'",
    "err || 'fallback'",
    'ready && error',
    'ready ? failure : null',
    'ready ? null : err',
    '`failed: ${err.message}`',
    "'failed: ' + failure",
    '(error as Error)!.message.trim()',
  ])('detects %s in JSX', (expression) => {
    const snippet = '{' + expression + '}'
    const result = fixture({ [sample]: '\nconst body = <p>' + snippet + '</p>' })
    expect(result.findings).toEqual([{ file: sample, line: 2, sink: 'JSX', snippet }])
    expect(describeErrorFindings(result)).toContain('用 explainError(error, t) 转换后再显示')
  })

  it.each([
    'data.detail',
    'data.error',
    'JSON.parse(body).detail',
    'JSON.parse(body).error',
    'task.error_message',
    'paper.parse_error',
    'provider.unavailable_reason',
    'rowErrors[id]',
    'uploadFailures?.[key]',
    'result.failures[key]',
  ])('requires localization for %s in JSX and translation calls', (value) => {
    expect(
      findings(`
        async function View() {
          const data = await response.json()
          return <p>{${value}}{t(${value})}{explainError(${value}, t)}</p>
        }
      `).map((item) => item.snippet),
    ).toEqual([`{${value}}`, `t(${value})`])
  })

  it('follows JSON detail through aliases and destructuring', () => {
    expect(
      findings(`
        const payload = JSON.parse(body)
        const { detail: reason } = payload
        const { detail } = await response.json()
        const view = <p>{reason}{detail}</p>
      `).map((item) => item.snippet),
    ).toEqual(['{reason}', '{detail}'])
  })

  it('allows event, progress and component details and local validation keys', () => {
    expect(
      findings(`
        import { LIMIT } from './constants'
        const fieldErrors = { empty: 'Required', limit: \`At most \${LIMIT} items\` }
        function View(props, event: CustomEvent<string>, progress) {
          return <p>{event.detail}{t(progress.detail)}{props.detail}{t(fieldErrors[key])}</p>
        }
      `),
    ).toEqual([])
  })

  it('flags an indexed table containing both fixed keys and raw errors', () => {
    expect(
      findings(`
        const rowErrors = { empty: 'Required', failed: task.error_message }
        const view = <p>{rowErrors[key]}</p>
      `).map((item) => item.snippet),
    ).toEqual(['{rowErrors[key]}'])
  })

  it.each([
    'aria-description',
    'aria-valuetext',
    'aria-roledescription',
    'aria-placeholder',
    'aria-braillelabel',
    'aria-brailleroledescription',
  ])('checks raw and translated errors in %s', (name) => {
    expect(
      findings(`
          <><p ${name}={error} /><p ${name}={t(error)} /><p ${name}={explainError(error, t)} /></>
        `).map((item) => item.sink),
    ).toEqual([name, 't'])
  })

  it('checks visible attributes and leaves data props to their receiving component', () => {
    expect(
      findings(`<Banner error={error} title={error} aria-label={err} placeholder={failure} alt={x.error} />`).map(
        (item) => item.sink,
      ),
    ).toEqual(['title', 'aria-label', 'placeholder', 'alt'])
  })

  it('reports the translation call once, including interpolations and shorthand values', () => {
    expect(
      findings(`
      const message = error.message
      const body = <p>{t(error)}{t('x: {{message}}', { message: error.message })}</p>
      i18n.t('x', { message })
    `).map((item) => item.snippet),
    ).toEqual(['t(error)', "t('x: {{message}}', { message: error.message })", "i18n.t('x', { message })"])
  })

  it('follows catch bindings and aliases into notification arguments', () => {
    expect(
      findings(`
      try {} catch (reason) {
        let text = (reason as Error).message
        const label = text.trim()
        notify('failed', {message: label})
      }
      save().catch((x) => window.alert(x.detail))
      notifyError(t('Failed'), error.message)
      notifyError(error.message, t('Failed'))
    `).map((item) => item.sink),
    ).toEqual(['notify', 'alert', 'notifyError'])
  })

  it('resolves setters by binding even when used later and shadowed in another component', () => {
    expect(
      findings(`
      function A() {
        const [text, publish] = React.useState('')
        const body = <p>{text}</p>
        save().catch((x) => publish(x.message))
        publish('')
        return body
      }
      function B() {
        const [text, publish] = useState('')
        publish(explainError(error, t))
        return <p>{text}</p>
      }
    `).map((item) => item.line),
    ).toEqual([4])
  })

  it('follows local functions through multiple returns, callbacks, and aliases', () => {
    expect(
      findings(`
      const describe = (err) => extract(err)
      function extract(err) {
        if (err instanceof Error) return err.message
        return 'fallback'
      }
      function safe() {
        const nested = () => error.message
        return t('fixed')
      }
      const text = describe(e)
      const body = <p>{safe()}{text}</p>
    `).map((item) => item.snippet),
    ).toEqual(['{text}'])
  })

  it('respects safe declarations, conditional guards, localizers and fixed keys', () => {
    expect(
      findings(`
      const error = <strong>Oops</strong>
      const hasError = x.error != null
      const [showError, setShowError] = useState(false)
      const saveError = explainError(x.error, t)
      const loadFailure = formatProviderError(err.message, t)
      const errorMessage = localizeTranslationFailure(failure, t)
      const body = <p>
        {error}{hasError}{showError}{saveError}{loadFailure}{errorMessage}
        {explainError(err, t)}{err && <p>Retry</p>}{failure ? 'retry' : 'ok'}
        {t('fixed')}{t('fixed', { message: explainError(x.error, t) })}
      </p>
      function B({error}) { return <p>{error && <p>Retry</p>}</p> }
    `),
    ).toEqual([])
  })

  it('checks aliases of options, destructured properties, and a translation ref', () => {
    expect(
      findings(`
      const { error: cause } = response
      const options = { message: cause.message }
      t('Failed: {{message}}', options)
      tRef.current(error)
      const saveError = tRef.current('Could not save')
      const body = <p>{saveError}</p>
    `).map((item) => item.sink),
    ).toEqual(['t', 't'])
  })

  it('accepts localized messages only when every state write is safe', () => {
    expect(
      findings(`
      const [status, setStatus] = useState(null)
      const [run, setRun] = useState(null)
      const message = formatProviderError(err.message, t)
      const payload = { message }
      setStatus(payload)
      setStatus({ message: t('saved') })
      setRun({ message: error.message })
      setRun({ message: t('complete') })
      const data = { error: explainError(err, t) }
      const body = <p>{status.message}{run.message}{data.error}</p>
    `).map((item) => item.snippet),
    ).toEqual(['{run.message}'])
  })

  it('terminates for recursive helpers and functional updates', () => {
    expect(
      findings(`
      const [text, setText] = useState('')
      setText(previous => ready ? previous : text)
      function detail() { return ready ? detail() : error.message }
      const body = <p>{text}{detail()}</p>
    `).map((item) => item.snippet),
    ).toEqual(['{detail()}'])
  })

  it('checks each helper call with its own arguments and collects writes from local callbacks', () => {
    expect(
      findings(`
      const detail = (value) => value.message
      const [rowError, setRowError] = useState(null)
      const fail = (failure) => setRowError(failure)
      fail(t('fixed'))
      const saveError = { save: 'Save failed', copy: 'Copy failed' }[action]
      const body = <p>{detail(error)}{detail({ message: t('fixed') })}{rowError}{t(saveError)}</p>
    `).map((item) => item.snippet),
    ).toEqual(['{detail(error)}'])
  })

  it('keeps an error prop separate from a same-named JSX variable', () => {
    expect(
      findings(`
      function A() { const error = <p />; return <p>{error}</p> }
      function B({error}) { return <p>{error}</p> }
    `).map((item) => item.line),
    ).toEqual([3])
  })

  it('requires each exception to match a current finding in the specified file', () => {
    const exceptions = [{ file: sample, snippet: '{error}', reason: '本地校验信息' }]
    expect(describeErrorFindings(fixture({ [sample]: '<p>{error}</p>' }, exceptions))).toBe('')
    const result = fixture(
      { [sample]: '<p>{explainError(error, t)}</p>', 'frontend/Other.tsx': '<p>{error}</p>' },
      exceptions,
    )
    expect(result.findings.map((item) => item.sink)).toEqual(['JSX', '失效例外'])
    expect(describeErrorFindings(result)).toContain('本地校验信息')
  })
})

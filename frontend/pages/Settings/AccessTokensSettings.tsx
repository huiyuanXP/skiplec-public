import { useEffect, useId, useState } from 'react'
import { Copy, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ModalFrame } from '@/components/ui/ModalFrame'
import { Tooltip } from '@/components/ui/Tooltip'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import {
  controlButton,
  controlDangerButton,
  controlField,
  controlPrimaryButton,
  controlQuietButton,
  controlSegmentTrack,
  focusRing,
  rowList,
} from '@/components/ui/controls'
import { IS_LOCAL_AUTH_MODE } from '@/contexts/AuthContext'
import { cn } from '@/lib/utils'
import { explainFailure } from '@/lib/providerErrors'
import {
  apiService,
  type AccessTokenInfo,
  type AccessTokenList,
  type CreateAccessTokenRequest,
  type WriteTier,
} from '@/services/api'

const tiers = {
  read: { label: 'Read-only', hint: 'View content only.' },
  propose: { label: 'Propose', hint: 'Review changes before they take effect.' },
  auto: { label: 'Automatic', hint: 'Apply changes immediately. You can undo them.' },
}

const initialToken = { name: '', tier: 'propose', days: '90' } as const

function TokenForm({ busy, create }: { busy: boolean; create: (request: CreateAccessTokenRequest) => void }) {
  const { t } = useTranslation()
  const [name, setName] = useState<string>(initialToken.name)
  const [tier, setTier] = useState<WriteTier>(initialToken.tier)
  const [days, setDays] = useState<string>(initialToken.days)
  const tierHintId = useId()
  const unsaved = name !== initialToken.name || tier !== initialToken.tier || days !== initialToken.days
  return (
    <form
      className="grid gap-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && name.trim()) {
          create({ name: name.trim(), write_tier: tier, ...(days && { expires_in_days: Number(days) }) })
        }
      }}
    >
      {unsaved && <SectionNotice kind="unsaved" />}
      <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
        <label className="grid gap-1.5 font-medium">
          {t('Token name')}
          <input
            className={`${controlField} h-9`}
            required
            maxLength={120}
            disabled={busy}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="grid gap-1.5 font-medium">
          {t('Valid for')}
          <Tooltip>
            <select
              aria-label={t('Valid for')}
              className={`${controlField} h-9`}
              value={days}
              disabled={busy}
              onChange={(event) => setDays(event.target.value)}
            >
              <option value="30">{t('30 days')}</option>
              <option value="90">{t('90 days')}</option>
              <option value="365">{t('1 year')}</option>
              <option value="">{t('Forever')}</option>
            </select>
          </Tooltip>
        </label>
      </div>
      <fieldset disabled={busy} className="min-w-0">
        <legend className="mb-1.5 font-medium">{t('Write tier')}</legend>
        <div className={cn(controlSegmentTrack, 'w-fit max-w-full flex-wrap')}>
          {(Object.keys(tiers) as WriteTier[]).map((id) => (
            <label key={id} className="relative flex h-8 items-center justify-center px-3">
              <Tooltip>
                <input
                  type="radio"
                  name="write_tier"
                  value={id}
                  checked={tier === id}
                  onChange={() => setTier(id)}
                  className={cn(
                    'peer absolute inset-0 cursor-pointer appearance-none rounded-sm hover:bg-foreground/[0.06] checked:bg-card checked:ring-1 checked:ring-inset checked:ring-foreground/15 disabled:cursor-not-allowed',
                    focusRing,
                  )}
                  aria-label={t(tiers[id].label)}
                  aria-describedby={tier === id ? tierHintId : undefined}
                />
              </Tooltip>
              <span className="pointer-events-none relative text-xs font-medium text-foreground/70 peer-checked:text-foreground peer-disabled:opacity-40">
                {t(tiers[id].label)}
              </span>
            </label>
          ))}
        </div>
        <p id={tierHintId} className="mt-1.5 text-muted-foreground">
          {t(tiers[tier].hint)}
        </p>
      </fieldset>
      <Tooltip>
        <button type="submit" disabled={busy || !name.trim()} className={`${controlPrimaryButton} justify-self-start`}>
          <Plus aria-hidden="true" />
          {t('Create token')}
        </button>
      </Tooltip>
    </form>
  )
}

function TokenSetup({ token, done }: { token: string; done: () => void }) {
  const { t } = useTranslation()
  const [feedback, setFeedback] = useState<'copied' | 'failed'>()
  const url = `${window.location.origin}/api/mcp`
  const snippets = [
    { title: t('Access token'), label: t('Copy token'), text: token },
    {
      title: 'Claude Code',
      label: t('Copy Claude Code command'),
      text: `claude mcp add --transport http --scope user skiplec ${url} --header "Authorization: Bearer ${token}"`,
    },
    {
      title: 'Codex',
      label: t('Copy Codex commands'),
      text: `export SKIPLEC_MCP_TOKEN=${token}\ncodex mcp add skiplec --url ${url} --bearer-token-env-var SKIPLEC_MCP_TOKEN`,
    },
  ]

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setFeedback('copied')
    } catch {
      setFeedback('failed')
    }
  }

  return (
    <div className="grid min-w-0 gap-3 text-sm">
      {feedback === 'failed' && <SectionNotice kind="failed" />}
      <p role="status" className="font-medium">
        {t('This token is shown only once. Copy it or the setup commands before leaving.')}
      </p>
      {snippets.map(({ title, label, text }) => (
        <div key={label} className="min-w-0 rounded-md bg-foreground/[0.06] p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="font-medium">{title}</h3>
            <Tooltip>
              <button type="button" className={controlButton} aria-label={label} onClick={() => copy(text)}>
                <Copy aria-hidden="true" />
                {t('Copy')}
              </button>
            </Tooltip>
          </div>
          <code className="ph-no-capture ph-mask block select-all whitespace-pre-wrap break-all text-xs leading-relaxed">
            {text}
          </code>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <Tooltip>
          <button type="button" className={controlPrimaryButton} onClick={done}>
            {t('Done')}
          </button>
        </Tooltip>
        <span role="status">
          {feedback === 'copied' && t('Copied')}
          {feedback === 'failed' && t('Copy failed. Select the text and copy it manually.')}
        </span>
      </div>
    </div>
  )
}

function TokenPanel({ busy, setBusy }: { busy: boolean; setBusy: (value: boolean) => void }) {
  const { t } = useTranslation()
  const [data, setData] = useState<AccessTokenList>()
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState<{ action: string; cause: unknown }>()
  const [issued, setIssued] = useState<{ id: string; token: string }>()
  const [pending, setPending] = useState<AccessTokenInfo>()

  useEffect(() => {
    if (busy || data) return
    let current = true
    apiService.listAccessTokens().then(
      (result) => {
        if (current) setData(result)
      },
      (cause) => {
        if (current) setError({ action: 'Could not load access tokens.', cause })
      },
    )
    return () => {
      current = false
    }
  }, [attempt, busy, data])

  async function create(input: CreateAccessTokenRequest) {
    if (busy || !data?.creatable) return
    setBusy(true)
    setError(undefined)
    try {
      const { token, ...info } = await apiService.createAccessToken(input)
      setData({ ...data, tokens: [info, ...data.tokens] })
      setIssued({ id: info.id, token })
    } catch (cause) {
      setError({ action: 'Could not create access token.', cause })
    } finally {
      setBusy(false)
    }
  }

  async function revoke() {
    if (busy || !pending || !data) return
    setBusy(true)
    setError(undefined)
    try {
      await apiService.revokeAccessToken(pending.id)
      setData({ ...data, tokens: data.tokens.filter((row) => row.id !== pending.id) })
      if (pending.id === issued?.id) setIssued(undefined)
    } catch (cause) {
      setError({ action: 'Could not revoke access token.', cause })
    } finally {
      setPending(undefined)
      setBusy(false)
    }
  }

  return (
    <PageSection
      title={t('Access tokens')}
      note={
        (data?.creatable ?? IS_LOCAL_AUTH_MODE)
          ? t('Connect Claude Code, Codex or another agent to Skiplec via MCP.')
          : t('On the hosted edition, connect your agent using OAuth.')
      }
    >
      {error && <SectionNotice kind="failed" />}
      {!data && !error && <p className="text-sm text-muted-foreground">{t('Loading…')}</p>}
      {data?.creatable &&
        (issued ? (
          <TokenSetup token={issued.token} done={() => setIssued(undefined)} />
        ) : (
          <TokenForm busy={busy} create={create} />
        ))}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-row text-sm text-destructive">
          {explainFailure(error.action, error.cause, t)}
          {!data && (
            <Tooltip>
              <button
                type="button"
                className={controlButton}
                onClick={() => {
                  setError(undefined)
                  setAttempt((value) => value + 1)
                }}
              >
                {t('Retry')}
              </button>
            </Tooltip>
          )}
        </div>
      )}
      {data?.tokens.length === 0 && <p className="text-sm text-muted-foreground">{t('No access tokens yet.')}</p>}
      {data && data.tokens.length > 0 && (
        <ul className={cn(rowList, 'min-w-0')}>
          {data.tokens.map((row) => {
            const expired = row.expires_at && Date.parse(row.expires_at) <= Date.now()
            return (
              <li key={row.id} className="flex items-center justify-between gap-row py-3">
                <div className="min-w-0">
                  <h3 className="break-all text-sm font-medium">{row.name}</h3>
                  <p className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                    <span>{t(tiers[row.write_tier].label)}</span>
                    <span>
                      {t('Created')} {new Date(row.created_at).toLocaleString()}
                    </span>
                    <span>
                      {row.last_used_at ? (
                        <>
                          {t('Last used')} {new Date(row.last_used_at).toLocaleString()}
                        </>
                      ) : (
                        t('Never used')
                      )}
                    </span>
                    {!row.expires_at ? (
                      <span>{t('Never expires')}</span>
                    ) : expired ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="rounded-sm bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                          {t('Expired')}
                        </span>
                        {new Date(row.expires_at).toLocaleString()}
                      </span>
                    ) : (
                      <span>
                        {t('Expires')} {new Date(row.expires_at).toLocaleString()}
                      </span>
                    )}
                  </p>
                </div>
                <Tooltip>
                  <button type="button" className={controlQuietButton} disabled={busy} onClick={() => setPending(row)}>
                    {t('Revoke')}
                  </button>
                </Tooltip>
              </li>
            )
          })}
        </ul>
      )}
      {pending && (
        <ModalFrame
          title={t('Revoke access token?')}
          onClose={() => setPending(undefined)}
          busy={busy}
          className="max-w-md"
          footer={
            <>
              <Tooltip>
                <button type="button" className={controlButton} disabled={busy} onClick={() => setPending(undefined)}>
                  {t('Cancel')}
                </button>
              </Tooltip>
              <Tooltip>
                <button type="button" className={controlDangerButton} disabled={busy} onClick={revoke}>
                  {t('Revoke token')}
                </button>
              </Tooltip>
            </>
          }
        >
          <p className="break-all font-medium">{pending.name}</p>
          <p className="mt-2 text-sm text-muted-foreground">
            {t('Agents using this token will immediately lose access to Skiplec.')}
          </p>
        </ModalFrame>
      )}
    </PageSection>
  )
}

export function AccessTokensSettings({ active = true }: { active?: boolean } = {}) {
  // Only the mutation lock survives a section change. A late response belongs to the old panel.
  const [busy, setBusy] = useState(false)
  return active ? <TokenPanel busy={busy} setBusy={setBusy} /> : null
}

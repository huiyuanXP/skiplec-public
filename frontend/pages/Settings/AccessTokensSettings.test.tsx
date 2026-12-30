import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocaleI18n } from '@/test/localeI18n'
import { AccessTokensSettings } from './AccessTokensSettings'

const i18n = createLocaleI18n('en', initReactI18next)
const row = {
  id: 'test/id',
  name: 'Local CLI',
  write_tier: 'propose',
  scopes: [],
  created_at: '2025-01-01T00:00:00Z',
  last_used_at: null,
  expires_at: null,
}
const secret = 'test-only-token'
const issued = () => Response.json({ ...row, token: secret }, { status: 201 })
const request = vi.fn<typeof fetch>()

async function enterName() {
  fireEvent.change(await screen.findByLabelText('Token name'), { target: { value: ' Local CLI ' } })
  return screen.getByText('Create token')
}

describe('Access tokens', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
    vi.stubGlobal(
      'fetch',
      request.mockReset().mockImplementation(async () => Response.json({ creatable: true, tokens: [] })),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('creates a 90-day proposal token and copies each command verbatim until Done', async () => {
    const user = userEvent.setup()
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    render(<AccessTokensSettings />)
    const create = await enterName()
    request.mockResolvedValueOnce(issued())
    await user.click(create)
    expect(request.mock.calls[0][0]).toBe('/api/access-tokens')
    expect(request.mock.calls[1]).toEqual(['/api/access-tokens', expect.objectContaining({ method: 'POST' })])
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({
      name: row.name,
      write_tier: 'propose',
      expires_in_days: 90,
    })
    const url = `${location.origin}/api/mcp`
    const claude = `claude mcp add --transport http --scope user skiplec ${url} --header "Authorization: Bearer ${secret}"`
    const codex = `export SKIPLEC_MCP_TOKEN=${secret}\ncodex mcp add skiplec --url ${url} --bearer-token-env-var SKIPLEC_MCP_TOKEN`
    expect(screen.getByText(/shown only once/)).toBeVisible()
    for (const [label, value] of [
      ['Copy token', secret],
      ['Copy Claude Code command', claude],
      ['Copy Codex commands', codex],
    ]) {
      const snippet = screen.getByText((_, node) => node?.textContent === value)
      expect(snippet).toBeVisible()
      expect(snippet).toHaveClass('ph-no-capture')
      await user.click(screen.getByLabelText(label))
      expect(await navigator.clipboard.readText()).toBe(value)
    }
    await user.click(screen.getByText('Done'))
    expect(document.body).not.toHaveTextContent(secret)
    expect(screen.getByText(row.name)).toBeVisible()
    expect(JSON.stringify(storage.mock.calls)).not.toContain(secret)
  })

  it('keeps the secret available for manual copying and clears it on revocation', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Permission denied'))
    render(<AccessTokensSettings />)
    const create = await enterName()
    request.mockResolvedValueOnce(issued())
    await user.click(create)
    await user.click(screen.getByLabelText('Copy token'))
    expect(screen.getByText(/copy it manually/)).toBeVisible()
    expect(screen.getByText(secret)).toBeVisible()
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await user.click(screen.getByText('Revoke'))
    await user.click(screen.getByText('Revoke token'))
    expect(document.body).not.toHaveTextContent(secret)
  })

  it('locks duplicate submissions until the request settles', async () => {
    render(<AccessTokensSettings />)
    const create = await enterName()
    let finish!: (response: Response) => void
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    fireEvent.click(create)
    expect(create).toBeDisabled()
    fireEvent.click(create)
    expect(request).toHaveBeenCalledTimes(2)
    await act(async () => finish(issued()))
    expect(screen.getByText(secret)).toBeVisible()
  })

  it('switches the write tier with the arrow keys and describes the selected one', async () => {
    const user = userEvent.setup()
    render(<AccessTokensSettings />)
    const propose = await screen.findByRole('radio', { name: 'Propose' })
    expect(propose).toBeChecked()
    expect(propose).toHaveAccessibleDescription('Review changes before they take effect.')

    propose.focus()
    await user.keyboard('{ArrowRight}')

    const auto = screen.getByRole('radio', { name: 'Automatic' })
    expect(auto).toBeChecked()
    expect(auto).toHaveFocus()
    expect(auto).toHaveAccessibleDescription('Apply changes immediately. You can undo them.')
    expect(screen.queryByText('Review changes before they take effect.')).not.toBeInTheDocument()
  })

  it('keeps the name, tier and permanent lifetime after a failed creation', async () => {
    render(<AccessTokensSettings />)
    const create = await enterName()
    fireEvent.click(screen.getByText('Read-only'))
    fireEvent.change(screen.getByLabelText('Valid for'), { target: { value: '' } })
    request.mockResolvedValueOnce(Response.json({ detail: 'Token limit reached' }, { status: 422 }))
    fireEvent.click(create)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not create access token. Token limit reached')
    expect(screen.getByLabelText('Token name')).toHaveValue(' Local CLI ')
    request.mockResolvedValueOnce(issued())
    fireEvent.click(create)
    await screen.findByText(secret)
    expect(JSON.parse(String(request.mock.calls[2][1]?.body))).toEqual({ name: row.name, write_tier: 'read' })
  })

  it.each(['before', 'after'])('discards the secret when leaving %s the creation response', async (when) => {
    const { rerender } = render(<AccessTokensSettings />)
    const create = await enterName()
    let finish!: (response: Response) => void
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve
      }),
    )
    fireEvent.click(create)
    if (when === 'after') {
      await act(async () => finish(issued()))
      expect(screen.getByText(secret)).toBeVisible()
    }
    rerender(<AccessTokensSettings active={false} />)
    expect(document.body).not.toHaveTextContent(secret)
    request.mockResolvedValueOnce(Response.json({ creatable: true, tokens: [row] }))
    rerender(<AccessTokensSettings active />)
    if (when === 'before') await act(async () => finish(issued()))
    expect(await screen.findByText(row.name)).toBeVisible()
    expect(document.body).not.toHaveTextContent(secret)
  })

  it('asks before revoking, retains the row on failure and accepts an empty 204 response', async () => {
    request.mockResolvedValueOnce(Response.json({ creatable: true, tokens: [row] }))
    render(<AccessTokensSettings />)
    fireEvent.click(await screen.findByText('Revoke'))
    const dialog = screen.getByRole('dialog', { name: 'Revoke access token?' })
    expect(dialog).toHaveTextContent(row.name)
    fireEvent.click(within(dialog).getByText('Cancel'))
    expect(request).toHaveBeenCalledTimes(1)
    request.mockResolvedValueOnce(Response.json({ detail: 'Access denied' }, { status: 403 }))
    fireEvent.click(screen.getByText('Revoke'))
    fireEvent.click(screen.getByText('Revoke token'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not revoke access token.')
    expect(screen.getByText(row.name)).toBeVisible()
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
    fireEvent.click(screen.getByText('Revoke'))
    fireEvent.click(screen.getByText('Revoke token'))
    expect(await screen.findByText('No access tokens yet.')).toBeVisible()
    expect(request).toHaveBeenLastCalledWith(
      '/api/access-tokens/test%2Fid',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('retries a failed load and displays usage and expiration', async () => {
    const used = {
      ...row,
      id: '2',
      name: 'Expired CLI',
      last_used_at: row.created_at,
      expires_at: '2025-02-01T00:00:00Z',
    }
    request
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ creatable: true, tokens: [row, used] }))
    render(<AccessTokensSettings />)
    expect(screen.getByText('Loading…')).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load access tokens.')
    fireEvent.click(screen.getByText('Retry'))
    expect(await screen.findByText(/Never used/)).toBeVisible()
    expect(screen.getByText(/Never expires/)).toBeVisible()
    expect(screen.getByText(/Last used/)).toHaveTextContent(new Date(used.last_used_at).toLocaleString())
    // Only the expired token carries a tag.
    expect(screen.getByText('Expired')).toBeVisible()
  })

  it('shows the hosted OAuth instructions without a creation form', async () => {
    await i18n.changeLanguage('zh')
    request.mockResolvedValueOnce(Response.json({ creatable: false, tokens: [] }))
    render(<AccessTokensSettings />)
    expect(await screen.findByText('线上版请通过 OAuth 授权外部 Agent。')).toBeVisible()
    expect(screen.queryByLabelText('令牌名称')).toBeNull()
    expect(screen.queryByText('创建令牌')).toBeNull()
  })
})

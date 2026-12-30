import { authErrorCases, createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { DisplayNameDialog } from './DisplayNameDialog'

createLocaleI18n('zh', initReactI18next)

const submitDisplayName = vi.fn()
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ needsSetup: true, submitDisplayName }),
}))

it.each(authErrorCases)('localizes setup errors and preserves unknown details (%s)', async (message, expected) => {
  const user = userEvent.setup()
  submitDisplayName.mockRejectedValueOnce(new Error(message))
  render(<DisplayNameDialog />)

  await user.type(screen.getByRole('textbox'), 'Alice')
  await user.click(screen.getByRole('checkbox'))
  await user.click(screen.getByRole('button'))
  expect(await screen.findByText(expected)).toBeVisible()
})

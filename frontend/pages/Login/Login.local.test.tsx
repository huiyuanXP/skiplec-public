import { Suspense } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { BrowserRouter, MemoryRouter } from 'react-router-dom'

const mockNavigate = vi.fn()

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

vi.mock('@clerk/clerk-react', () => ({
  SignIn: () => {
    throw new Error('Clerk SignIn should not render in local mode')
  },
  SignUp: () => {
    throw new Error('Clerk SignUp should not render in local mode')
  },
  useAuth: () => {
    throw new Error('Clerk auth hook should not run in local mode')
  },
}))

const target = '/html-notes?note=n1&panel=chat#sec-2'

describe('Login in local auth mode', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.stubEnv('VITE_AUTH_MODE', 'local')
  })

  it('redirects to the app without loading Clerk', async () => {
    const { Login } = await import('./Login')

    render(
      <BrowserRouter>
        <Login />
      </BrowserRouter>,
    )

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/html-notes', { replace: true })
    })
  })

  it.each([
    ['returns to the original address', target, target],
    ['opens the default page for an external address', '//evil.com', '/html-notes'],
  ])('%s', async (_case, redirect, destination) => {
    const { Login } = await import('./Login')

    render(
      <MemoryRouter initialEntries={[`/login?redirect=${encodeURIComponent(redirect)}`]}>
        <Login />
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(destination, { replace: true })
    })
    expect(mockNavigate).toHaveBeenCalledTimes(1)
  })

  it.each(['/login', '/sign-up'])('returns to the original address from the %s route', async (path) => {
    const { CORE_ROUTES } = await import('../../platform/routes')
    const route = CORE_ROUTES.find((candidate) => candidate.path === path)

    render(
      <MemoryRouter initialEntries={[`${path}?redirect=${encodeURIComponent(target)}`]}>
        <Suspense fallback={null}>{route?.render({})}</Suspense>
      </MemoryRouter>,
    )

    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith(target, { replace: true })
    })
  })
})

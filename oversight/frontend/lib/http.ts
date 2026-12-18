// Every call to the Auden Oversight backend goes through apiFetch, so the session
// cookie is always sent and an expired session always lands on the sign-in page.

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:8000'

const LOGIN_PATH = '/login'

export function toLogin() {
  if (typeof window === 'undefined') return
  const here = window.location.pathname.replace(/\/$/, '') || '/'
  if (here === LOGIN_PATH) return
  const back = here === '/' ? '' : `?next=${encodeURIComponent(window.location.pathname + window.location.search)}`
  window.location.replace(`${LOGIN_PATH}${back}`)
}

/** fetch, with the session cookie. A 401 sends the browser to sign in. */
export async function apiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, { credentials: 'include', ...init })
  if (res.status === 401) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    // A failed sign-in is also a 401; the sign-in page shows that itself.
    if (!url.includes('/auth/')) toLogin()
  }
  return res
}

export type Me = {
  id: string
  username: string
  display_name?: string | null
  role: string
  permissions: string[]
}

async function detail(res: Response, fallback: string): Promise<string> {
  try {
    const body = await res.json()
    if (typeof body?.detail === 'string') return body.detail
  } catch {
    // not JSON
  }
  return fallback
}

export async function fetchMe(): Promise<Me | null> {
  const res = await apiFetch(`${API_URL}/auth/me`, { cache: 'no-store' })
  if (res.status === 401) return null
  if (!res.ok) throw new Error(await detail(res, `Could not read your account (${res.status})`))
  return (await res.json()) as Me
}

export async function fetchAuthStatus(): Promise<{ setup_required: boolean; password_min_length: number }> {
  const res = await apiFetch(`${API_URL}/auth/status`, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Auden Oversight is not answering (${res.status})`)
  return res.json()
}

export async function signIn(username: string, password: string, setup = false): Promise<Me> {
  const res = await apiFetch(`${API_URL}/auth/${setup ? 'setup' : 'login'}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  if (!res.ok) throw new Error(await detail(res, 'Could not sign in'))
  return (await res.json()) as Me
}

export async function signOut(): Promise<void> {
  await apiFetch(`${API_URL}/auth/logout`, { method: 'POST' })
  if (typeof window !== 'undefined') window.location.replace(LOGIN_PATH)
}

export async function apiError(res: Response, fallback: string): Promise<string> {
  return detail(res, fallback)
}

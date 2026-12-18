'use client'

import { ReactNode, createContext, useContext, useEffect, useState } from 'react'
import { usePathname } from 'next/navigation'
import { Me, fetchMe, toLogin } from '@/lib/http'

type Auth = { me: Me | null; can: (permission: string) => boolean }

const AuthContext = createContext<Auth>({ me: null, can: () => false })

export function useAuth(): Auth {
  return useContext(AuthContext)
}

export function isLoginPath(pathname: string | null): boolean {
  return (pathname ?? '').replace(/\/$/, '') === '/login'
}

/** Shows the application only to someone who is signed in. The backend enforces
 *  every permission itself; this decides what is worth showing. */
export default function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const onLogin = isLoginPath(pathname)
  const [me, setMe] = useState<Me | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (onLogin) return
    let stop = false
    fetchMe()
      .then((found) => {
        if (stop) return
        if (found) setMe(found)
        else toLogin()
      })
      .catch((err: any) => {
        if (!stop) setError(err?.message || 'Auden Oversight is not answering')
      })
    return () => {
      stop = true
    }
  }, [onLogin])

  if (onLogin) return <>{children}</>
  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6 text-sm text-[var(--auden-danger)]">{error}</div>
    )
  }
  if (!me) return <div className="min-h-screen" />

  const can = (permission: string) => me.permissions.includes(permission)
  return <AuthContext.Provider value={{ me, can }}>{children}</AuthContext.Provider>
}

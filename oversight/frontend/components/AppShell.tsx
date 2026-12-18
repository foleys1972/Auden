'use client'

import { ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import AuthGate, { isLoginPath } from './AuthGate'
import SidebarNav from './SidebarNav'

export default function AppShell({ children }: { children: ReactNode }) {
  const onLogin = isLoginPath(usePathname())

  return (
    <div className="min-h-screen bg-[var(--auden-body)] text-[var(--auden-text)]">
      <AuthGate>
        {onLogin ? (
          children
        ) : (
          <div className="flex">
            <SidebarNav />
            <div className="flex-1 min-w-0">
              <div className="px-6 py-6">{children}</div>
            </div>
          </div>
        )}
      </AuthGate>
    </div>
  )
}

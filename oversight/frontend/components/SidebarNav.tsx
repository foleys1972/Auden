'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  HomeIcon,
  MagnifyingGlassIcon,
  ArrowUpTrayIcon,
  ChartBarIcon,
  EyeIcon,
  DocumentTextIcon,
  ClipboardDocumentListIcon,
  BriefcaseIcon,
  TagIcon,
  Cog6ToothIcon,
  UserCircleIcon,
  CommandLineIcon,
  LanguageIcon,
  UsersIcon,
  ArrowTopRightOnSquareIcon,
  IdentificationIcon,
} from '@heroicons/react/24/outline'
import clsx from 'clsx'
import { signOut } from '@/lib/http'
import { useAuth } from './AuthGate'
import { useColorScheme } from './theme'
import { useCaptureLink } from './useCaptureLink'

const standalone = new Set(['/uploads', '/qa', '/transcriptions', '/logs'])

// `needs` is the permission without which the page has nothing to show.
// It only hides the link: the backend refuses the requests either way.
const nav: { name: string; href: string; icon: typeof HomeIcon; needs?: string }[] = [
  { name: 'Home', href: '/', icon: HomeIcon },
  { name: 'Search', href: '/search', icon: MagnifyingGlassIcon },
  { name: 'People', href: '/people', icon: IdentificationIcon },
  { name: 'Uploads', href: '/uploads', icon: ArrowUpTrayIcon, needs: 'review.write' },
  { name: 'QA Dashboard', href: '/qa', icon: ChartBarIcon },
  { name: 'Surveillance', href: '/surveillance', icon: EyeIcon },
  { name: 'Reports', href: '/reports', icon: DocumentTextIcon },
  { name: 'Transcriptions', href: '/transcriptions', icon: LanguageIcon },
  { name: 'Case Management', href: '/cases', icon: BriefcaseIcon },
  { name: 'Lexicons', href: '/lexicons', icon: TagIcon },
  { name: 'Audit', href: '/audit', icon: ClipboardDocumentListIcon, needs: 'audit.read' },
  { name: 'Live Logs', href: '/logs', icon: CommandLineIcon, needs: 'audit.read' },
  { name: 'User Settings', href: '/settings/user', icon: UserCircleIcon },
  { name: 'System Settings', href: '/settings/system', icon: Cog6ToothIcon, needs: 'config.write' },
  { name: 'Accounts', href: '/settings/accounts', icon: UsersIcon, needs: 'users.manage' },
]

export default function SidebarNav() {
  const pathname = usePathname()
  const { dark, toggle } = useColorScheme()
  const { status } = useCaptureLink()
  const { me, can } = useAuth()
  const allowed = nav.filter((item) => !item.needs || can(item.needs))
  const items = status && !status.connected ? allowed : allowed.filter((item) => !standalone.has(item.href))
  // Auden Capture's web console is served from the address this server links to; the theme travels with the link
  const captureHref = (() => {
    if (!status?.connected || !status.console_url) return null
    try {
      const u = new URL(status.console_url)
      u.searchParams.set('theme', dark ? 'dark' : 'light')
      return u.toString()
    } catch {
      return null
    }
  })()

  return (
    <aside className="sticky top-0 flex h-screen w-64 shrink-0 flex-col border-r border-[var(--auden-border)] bg-[var(--auden-surface)]">
      <div className="px-5 py-5">
        <div className="flex items-center gap-3 text-lg font-semibold tracking-tight text-[var(--auden-text)]">
          <img src="/auden-icon.svg" alt="" width={32} height={32} />
          Auden Oversight
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 pb-6">
        <div className="space-y-1">
          {items.map((item) => {
            const active = pathname === item.href || (item.href !== '/' && pathname?.startsWith(item.href))
            const Icon = item.icon

            return (
              <Link
                key={item.href}
                href={item.href}
                className={clsx(
                  'flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                  active
                    ? 'bg-[var(--auden-active)] text-[var(--auden-active-text)]'
                    : 'text-[var(--auden-secondary)] hover:bg-[var(--auden-hover)] hover:text-[var(--auden-text)]'
                )}
              >
                <Icon className={clsx('h-5 w-5', active ? 'text-[var(--auden-icon)]' : 'text-[var(--auden-muted)]')} />
                <span>{item.name}</span>
              </Link>
            )
          })}
        </div>
      </nav>
      <div className="mt-auto px-3 pb-4">
        {captureHref && (
          <a
            href={captureHref}
            target="_blank"
            rel="noopener"
            title="Open Auden Capture (recordings, search and replay, estate health) in a new tab"
            className="mb-1 flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-[var(--auden-secondary)] hover:bg-[var(--auden-hover)] hover:text-[var(--auden-text)]"
          >
            <img src="/auden-icon.svg" alt="" width={20} height={20} />
            <span className="flex-1">Auden Capture</span>
            <ArrowTopRightOnSquareIcon className="h-4 w-4 text-[var(--auden-muted)]" />
          </a>
        )}
        {me && (
          <div className="mb-2 border-t border-[var(--auden-border)] px-3 pt-3">
            <div className="truncate text-sm font-medium text-[var(--auden-text)]">{me.display_name || me.username}</div>
            <div className="text-xs capitalize text-[var(--auden-muted)]">{me.role === 'admin' ? 'Administrator' : me.role}</div>
            <div className="mt-2 flex gap-3 text-xs">
              <Link href="/settings/password" className="text-[var(--auden-secondary)] underline hover:text-[var(--auden-text)]">
                Change password
              </Link>
              <button
                type="button"
                onClick={() => signOut()}
                className="text-[var(--auden-secondary)] underline hover:text-[var(--auden-text)]"
              >
                Sign out
              </button>
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={toggle}
          aria-label="Toggle colour scheme"
          suppressHydrationWarning
          className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-[var(--auden-secondary)] hover:bg-[var(--auden-hover)] hover:text-[var(--auden-text)]"
        >
          {dark ? (
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4" strokeLinecap="round" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M21 14.5A8.5 8.5 0 1 1 9.5 3 7 7 0 0 0 21 14.5z" strokeLinejoin="round" />
            </svg>
          )}
          {dark ? 'Light theme' : 'Dark theme'}
        </button>
      </div>
    </aside>
  )
}

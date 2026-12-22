'use client'

import { Suspense } from 'react'
import PersonDay from '@/components/PersonDay'

export default function PeoplePage() {
  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-6">
          <h1 className="text-3xl font-semibold">People</h1>
          <p className="mt-2 text-sm text-[var(--auden-muted)]">
            One person&apos;s day across calls, meetings and chats from Auden Capture, as a timeline or a table.
          </p>
        </div>
        <Suspense fallback={null}>
          <PersonDay />
        </Suspense>
      </div>
    </main>
  )
}

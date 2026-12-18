'use client'

import CaptureCalls from '@/components/CaptureCalls'

export default function SearchPage() {
  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-6">
          <h1 className="text-3xl font-semibold">Search</h1>
          <p className="mt-2 text-sm text-[var(--auden-muted)]">
            Search words, users, lines, CLI and the number dialled across calls and chats from Auden Capture.
          </p>
        </div>
        <CaptureCalls />
      </div>
    </main>
  )
}

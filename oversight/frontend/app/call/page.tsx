import { Suspense } from 'react'
import CallPageClient from './CallPageClient'

export const dynamic = 'force-static'

export default function CallPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-300">Loading…</div>}>
      <CallPageClient />
    </Suspense>
  )
}

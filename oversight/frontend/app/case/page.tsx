import { Suspense } from 'react'
import CasePageClient from './CasePageClient'

export const dynamic = 'force-static'

export default function CasePage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-300">Loading…</div>}>
      <CasePageClient />
    </Suspense>
  )
}

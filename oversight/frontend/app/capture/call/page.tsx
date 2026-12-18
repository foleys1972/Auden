import { Suspense } from 'react'
import CaptureCallClient from './CaptureCallClient'

export const dynamic = 'force-static'

export default function CaptureCallPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-400">Loading…</div>}>
      <CaptureCallClient />
    </Suspense>
  )
}

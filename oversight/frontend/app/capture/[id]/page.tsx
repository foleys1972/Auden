import { Suspense } from 'react'
import { CaptureCallView } from '../call/CaptureCallClient'

export function generateStaticParams() {
  return [{ id: 'placeholder' }]
}

export default function CaptureCallPage({ params }: { params: { id: string } }) {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-400">Loading…</div>}>
      <CaptureCallView id={params.id} />
    </Suspense>
  )
}

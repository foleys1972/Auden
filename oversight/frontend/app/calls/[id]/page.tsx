import 'server-only'

import CallDetailClient from './CallDetailClient'

export const dynamicParams = false

export async function generateStaticParams(): Promise<Array<{ id: string }>> {
  return [{ id: 'placeholder' }]
}

export default function CallDetailPage({ params }: { params: { id: string } }) {
  return <CallDetailClient id={String(params?.id || '')} />
}


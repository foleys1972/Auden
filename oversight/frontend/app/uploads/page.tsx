'use client'

import { useState } from 'react'
import CallUpload from '@/components/CallUpload'
import CallList from '@/components/CallList'

export default function UploadsPage() {
  const [refreshTrigger, setRefreshTrigger] = useState(0)

  const handleUploadSuccess = () => {
    setRefreshTrigger((prev) => prev + 1)
  }

  return (
    <main>
      <div className="max-w-7xl">
        <div className="mb-8">
          <h1 className="text-3xl font-semibold text-slate-100">Uploads</h1>
          <p className="mt-2 text-sm text-slate-400">Upload call recordings for transcription and analysis.</p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
          <div>
            <CallUpload onUploadSuccess={handleUploadSuccess} />
          </div>
          <div>
            <CallList refreshTrigger={refreshTrigger} />
          </div>
        </div>
      </div>
    </main>
  )
}

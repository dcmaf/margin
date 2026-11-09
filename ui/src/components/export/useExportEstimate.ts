import { useEffect, useState } from 'react'
import { estimateExport, type ExportRequest } from '../../lib/exportApi'

const DEBOUNCE_MS = 400

export interface ExportEstimate {
  bytes: number | null
  warnings: string[]
}

const EMPTY: ExportEstimate = { bytes: null, warnings: [] }

/** Debounced size estimate; the in-flight request is aborted on change/unmount. */
export function useExportEstimate(req: ExportRequest | null): ExportEstimate {
  // Results are tagged with the request key, so a stale one is never shown.
  const [result, setResult] = useState<{ key: string; estimate: ExportEstimate } | null>(null)
  const key = req && req.files.length + req.appendix.length > 0
    ? JSON.stringify([req.files, req.appendix, req.format]) : ''

  useEffect(() => {
    if (!key || !req) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      estimateExport(req, controller.signal)
        .then((estimate) => setResult({ key, estimate }))
        .catch((err: unknown) => {
          if (!controller.signal.aborted) console.warn('Export size estimate failed:', err)
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `key` captures every field that changes the estimate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  return result && result.key === key ? result.estimate : EMPTY
}

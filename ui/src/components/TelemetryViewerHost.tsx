import { useTelemetryViewerStore } from '../stores/telemetryViewerStore'
import { TelemetryViewerModal } from './TelemetryViewerModal'

/** The app-wide telemetry viewer opened through useTelemetryViewerStore. */
export function TelemetryViewerHost() {
  const viewing = useTelemetryViewerStore((s) => s.viewing)
  const close = useTelemetryViewerStore((s) => s.close)
  return (
    <TelemetryViewerModal
      isOpen={viewing !== null}
      onClose={close}
      title={viewing?.title ?? ''}
      telemetry={viewing?.data ?? null}
    />
  )
}

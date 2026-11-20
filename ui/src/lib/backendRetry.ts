/**
 * Startup loads (settings, the workspace file list) fail when the page loads
 * before the backend is up — e.g. Vite reloads the tab as soon as it restarts,
 * while uvicorn is still importing. There is no event for "backend is back", so
 * those loads retry with exponential backoff (1s, 2s, 4s … capped at 30s).
 */
export const RETRY_BASE_MS = 1000
export const RETRY_MAX_MS = 30000

export function retryDelay(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt))
}

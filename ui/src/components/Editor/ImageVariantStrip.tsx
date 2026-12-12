import { X } from 'lucide-react'
import { toDisplaySrc } from '../../lib/media'
import { describeVariant } from '../../lib/imageVariants'
import { ConfirmModal } from '../ConfirmModal'
import type { ImageVariantsState } from './useImageVariants'

/** Thumbnails of every variant in the image's series, with removal. */
export function ImageVariantStrip({ srcPath, variants }: { srcPath: string; variants: ImageVariantsState }) {
  const { group, available, removing } = variants
  if (!group) return null
  return (
    <div
      className="margin-image__variants"
      role="dialog"
      aria-label="Image variants"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="margin-image__variants-grid">
        {group.variants.map((v, i) => {
          const isCurrent = v.path === srcPath
          const missing = v.exists === false
          return (
            <div key={v.path} className={`margin-image__variant${isCurrent ? ' margin-image__variant--current' : ''}`}>
              <button
                type="button"
                disabled={missing || removing}
                title={missing ? `File missing: ${v.path}` : describeVariant(v)}
                aria-label={`Show variant ${i + 1}${isCurrent ? ' (shown)' : ''}`}
                aria-current={isCurrent || undefined}
                className="margin-image__variant-thumb"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => variants.showVariant(v.path)}
              >
                {missing
                  ? <span className="margin-image__variant-missing">missing</span>
                  : <img src={toDisplaySrc(v.path)} alt="" draggable={false} loading="lazy" />}
              </button>
              {!isCurrent && (
                <button
                  type="button"
                  title="Remove this variant"
                  aria-label={`Remove variant ${i + 1}`}
                  disabled={removing}
                  className="margin-image__variant-remove"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => variants.removeOne(v.path)}
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          )
        })}
      </div>
      <div className="margin-image__variants-footer">
        <div className="flex items-center gap-1.5 ml-auto">
          <button
            type="button"
            disabled={removing || available.length < 2}
            title="Switch to the neighbouring variant and remove this one from the series"
            className="margin-image__variants-keep"
            onMouseDown={(e) => e.preventDefault()}
            onClick={variants.removeShown}
          >
            Remove shown
          </button>
          <button
            type="button"
            disabled={removing}
            title="Remove every other variant from the series"
            className="margin-image__variants-keep"
            onMouseDown={(e) => e.preventDefault()}
            onClick={variants.keepOnly}
          >
            Keep only this
          </button>
        </div>
      </div>
    </div>
  )
}

/** Confirm dialog for a pending variant removal, with the delete option. */
export function RemoveVariantsDialog({ variants }: { variants: ImageVariantsState }) {
  const pending = variants.pendingRemoval
  if (!pending) return null
  const n = pending.paths.length
  return (
    <ConfirmModal
      title={pending.title}
      message={pending.message}
      // Fixed label: a wider one would slide Cancel out from under the
      // cursor right after ticking the box. Red styling marks deletion.
      confirmLabel="Remove"
      danger={variants.deleteFiles}
      onConfirm={variants.confirmRemoval}
      onClose={variants.cancelRemoval}
    >
      <label className="flex items-start gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={variants.deleteFiles}
          onChange={(e) => variants.setDeleteFiles(e.target.checked)}
        />
        <span>
          Also delete the {n === 1 ? 'file' : `${n} files`} from assets/generated
          <span className="block text-[var(--text-muted)]">
            Permanent. Files still used by a chapter, and uploaded images, are kept.
          </span>
          {variants.deleteFiles && (
            <span className="block mt-1 text-[var(--danger)]">
              Undo won’t bring a deleted file back — undoing to it leaves a broken image.
            </span>
          )}
        </span>
      </label>
    </ConfirmModal>
  )
}

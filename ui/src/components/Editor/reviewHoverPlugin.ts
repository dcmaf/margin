import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { REVIEW_ANCHOR_SELECTOR } from '../../lib/reviewIssueDecorations'

/** Which anchor of which issue a review highlight belongs to; carried as its decoration's spec. */
export interface ReviewAnchorSpec {
  reviewId: string
  anchorIndex: number
}

export const reviewHoverKey = new PluginKey<ReviewAnchorSpec | null>('reviewHover')

function sameAnchor(a: ReviewAnchorSpec | null, b: ReviewAnchorSpec | null): boolean {
  return a?.reviewId === b?.reviewId && a?.anchorIndex === b?.anchorIndex
}

function anchorAt(target: EventTarget | null): ReviewAnchorSpec | null {
  if (!(target instanceof Element)) return null
  const el = target.closest<HTMLElement>(REVIEW_ANCHOR_SELECTOR)
  if (!el?.dataset.reviewId) return null
  return { reviewId: el.dataset.reviewId, anchorIndex: Number(el.dataset.anchorIndex ?? 0) || 0 }
}

function setHovered(view: EditorView, next: ReviewAnchorSpec | null): void {
  if (sameAnchor(reviewHoverKey.getState(view.state) ?? null, next)) return
  view.dispatch(view.state.tr.setMeta(reviewHoverKey, { hovered: next }))
}

/**
 * Marks the whole highlight under the pointer `hovered`. The editor draws a highlight in pieces
 * wherever the formatting changes (italics) or a paragraph ends, so CSS `:hover` would light only
 * the piece under the pointer and one quote would look like several.
 */
export function reviewHoverPlugin(highlightsOf: (state: EditorState) => DecorationSet): Plugin<ReviewAnchorSpec | null> {
  return new Plugin<ReviewAnchorSpec | null>({
    key: reviewHoverKey,
    state: {
      init: () => null,
      apply(tr, hovered) {
        const meta = tr.getMeta(reviewHoverKey) as { hovered: ReviewAnchorSpec | null } | undefined
        return meta ? meta.hovered : hovered
      },
    },
    props: {
      decorations(state) {
        const hovered = reviewHoverKey.getState(state) ?? null
        if (!hovered) return DecorationSet.empty
        const pieces = highlightsOf(state).find(undefined, undefined, spec => sameAnchor(spec as ReviewAnchorSpec, hovered))
        return DecorationSet.create(state.doc, pieces.map(d => Decoration.inline(d.from, d.to, { class: 'hovered' })))
      },
      handleDOMEvents: {
        mouseover(view, event) {
          setHovered(view, anchorAt(event.target))
          return false
        },
        mouseleave(view) {
          setHovered(view, null)
          return false
        },
      },
    },
  })
}

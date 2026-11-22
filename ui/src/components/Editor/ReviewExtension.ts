import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { useReviewIssueStore, type ReviewIssue, type RevisionStatus } from '../../stores/reviewIssueStore'
import { useEditorStore } from '../../stores/editorStore'
import { resolveIssueAnchor } from '../../lib/anchorResolver'

export interface ReviewExtensionOptions {
  highlightClass?: string
}

export const reviewPluginKey = new PluginKey<ReviewPluginState>('reviewHighlight')

interface ActiveIssueAnchor {
  id: string
  from: number
  to: number
  category: string
  status: 'pending' | 'applied' | 'dismissed'
}

interface ReviewPluginState {
  decorations: DecorationSet
  anchors: ActiveIssueAnchor[]
  invalidatedIssueIds: string[]
}

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    reviewExtension: {
      syncReviewDecorations: () => ReturnType
      applyReviewIssue: (issueId: string) => ReturnType
      dismissReviewIssue: (issueId: string) => ReturnType
      revertReviewIssue: (issueId: string) => ReturnType
    }
  }
}

function revisionBadge(issueId: string, revision: RevisionStatus, title: string) {
  return () => {
    const el = document.createElement('span')
    el.className = `margin-review-badge ${revision === 'ready' ? 'revised' : 'revising'}`
    el.dataset.reviewId = issueId
    el.title = title
    el.contentEditable = 'false'
    return el
  }
}

function buildDecorations(doc: any, anchors: ActiveIssueAnchor[], selectedId: string | null): DecorationSet {
  const mode = useEditorStore.getState().mode
  if (mode !== 'review') {
    return DecorationSet.empty
  }

  const decos: Decoration[] = []
  const docSize = doc.content.size
  const revisions = useReviewIssueStore.getState().revisionStatus

  for (const a of anchors) {
    if (a.from < a.to && a.to <= docSize) {
      const isSelected = a.id === selectedId
      // Shown only while the issue's dialog is closed; the open dialog shows its own progress
      const revision = isSelected ? undefined : revisions[a.id]
      const statusClass = a.status ? ` ${a.status}` : ''
      const revisionClass = revision ? (revision === 'ready' ? ' revised' : ' revising') : ''
      const cls = `margin-review-highlight${statusClass}${revisionClass}${isSelected ? ' active' : ''}`
      const title =
        revision === 'ready'
          ? 'New suggestion ready — click to view'
          : revision
            ? `${revision === 'refine' ? 'Refining' : 'Regenerating'} suggestion…`
            : a.status === 'applied'
              ? 'Applied review suggestion — click to view or revert'
              : a.status === 'dismissed'
                ? 'Dismissed review issue — click to reopen'
                : `Review feedback (${a.category}) — click to view`

      decos.push(
        Decoration.inline(a.from, a.to, {
          class: cls,
          'data-review-id': a.id,
          'data-category': a.category,
          'data-status': a.status,
          title,
        })
      )
      if (revision) {
        decos.push(
          Decoration.widget(a.to, revisionBadge(a.id, revision, title), {
            side: 1,
            key: `review-badge-${a.id}-${revision}`,
            ignoreSelection: true,
          })
        )
      }
    }
  }

  return DecorationSet.create(doc, decos)
}

function getActiveChapterIssues(): ReviewIssue[] {
  const mode = useEditorStore.getState().mode
  if (mode !== 'review') return []

  const currentPath = useEditorStore.getState().currentFilePath
  if (!currentPath) return []
  const normCurrent = currentPath.replace(/\\/g, '/')
  const issues = useReviewIssueStore.getState().issues

  return issues.filter(iss => {
    if (iss.status === 'stale' || !iss.range) return false
    const iNorm = iss.chapter.replace(/\\/g, '/')
    return iNorm === normCurrent || iNorm.endsWith(normCurrent) || normCurrent.endsWith(iNorm)
  })
}

let staleTimeout: ReturnType<typeof setTimeout> | null = null

export const ReviewExtension = Extension.create<ReviewExtensionOptions>({
  name: 'reviewExtension',

  onDestroy() {
    if (staleTimeout) {
      clearTimeout(staleTimeout)
      staleTimeout = null
    }
  },

  addOptions() {
    return {
      highlightClass: 'margin-review-highlight',
    }
  },

  addCommands() {
    return {
      syncReviewDecorations: () => ({ tr, dispatch }) => {
        if (dispatch) {
          tr.setMeta(reviewPluginKey, { type: 'SYNC' })
          dispatch(tr)
        }
        return true
      },

      applyReviewIssue: (issueId: string) => ({ tr, dispatch, editor }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false

        let range = issue.range
        if (!range || range.from > range.to || range.to > tr.doc.content.size) {
          const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
          range = resolveIssueAnchor(editor, issue.prefix, targetQuote, issue.suffix)
          if (range) {
            useReviewIssueStore.getState().updateIssueRange(issueId, range)
          }
        }
        if (!range || range.from > range.to || range.to > tr.doc.content.size) return false

        const { from, to } = range
        const replacement = issue.suggested_replacement

        if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'APPLYING',
            issueId,
            replacementLength: replacement.length,
          })
          tr.insertText(replacement, from, to)
          dispatch(tr)
          useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + replacement.length })
          useReviewIssueStore.getState().resolveIssue(issueId, 'applied')
        }
        return true
      },

      revertReviewIssue: (issueId: string) => ({ tr, dispatch, editor }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false

        let range = issue.range
        if (!range || range.from > range.to || range.to > tr.doc.content.size) {
          const targetQuote = issue.status === 'applied' ? issue.suggested_replacement : issue.exact_quote
          range = resolveIssueAnchor(editor, issue.prefix, targetQuote, issue.suffix)
          if (range) {
            useReviewIssueStore.getState().updateIssueRange(issueId, range)
          }
        }
        if (!range || range.from > range.to || range.to > tr.doc.content.size) return false

        const { from, to } = range
        const originalText = issue.exact_quote

        if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'REVERTING',
            issueId,
            originalLength: originalText.length,
          })
          tr.insertText(originalText, from, to)
          dispatch(tr)
          useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + originalText.length })
          useReviewIssueStore.getState().resolveIssue(issueId, 'pending')
        }
        return true
      },

      dismissReviewIssue: (issueId: string) => ({ tr, dispatch }) => {
        const issue = useReviewIssueStore.getState().issues.find(i => i.id === issueId)
        if (!issue) return false

        if (issue.status === 'applied' && issue.range) {
          const { from, to } = issue.range
          if (from <= to && to <= tr.doc.content.size) {
            const originalText = issue.exact_quote
            if (dispatch) {
              tr.setMeta(reviewPluginKey, {
                type: 'REVERTING',
                issueId,
                originalLength: originalText.length,
              })
              tr.insertText(originalText, from, to)
              dispatch(tr)
              useReviewIssueStore.getState().updateIssueRange(issueId, { from, to: from + originalText.length })
            }
          }
        } else if (dispatch) {
          tr.setMeta(reviewPluginKey, {
            type: 'DISMISSING',
            issueId,
          })
          dispatch(tr)
        }
        useReviewIssueStore.getState().resolveIssue(issueId, 'dismissed')
        return true
      },
    }
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<ReviewPluginState>({
        key: reviewPluginKey,

        state: {
          init(_, { doc }) {
            const activeIssues = getActiveChapterIssues()
            const selectedId = useReviewIssueStore.getState().selectedIssueId
            const docSize = doc.content.size
            const anchors: ActiveIssueAnchor[] = []
            for (const iss of activeIssues) {
              if (iss.range && iss.range.from < iss.range.to && iss.range.to <= docSize) {
                anchors.push({
                  id: iss.id,
                  from: iss.range.from,
                  to: iss.range.to,
                  category: iss.category,
                  status: (iss.status as 'pending' | 'applied' | 'dismissed') || 'pending',
                })
              }
            }

            return {
              decorations: buildDecorations(doc, anchors, selectedId),
              anchors,
              invalidatedIssueIds: [],
            }
          },

          apply(tr, oldPluginState, _oldEditorState, newEditorState) {
            const meta = tr.getMeta(reviewPluginKey)

            // If sync metadata was passed or active issues changed externally
            if (meta?.type === 'SYNC') {
              const activeIssues = getActiveChapterIssues()
              const selectedId = useReviewIssueStore.getState().selectedIssueId
              const docSize = newEditorState.doc.content.size
              const anchors: ActiveIssueAnchor[] = []
              for (const iss of activeIssues) {
                if (iss.range && iss.range.from < iss.range.to && iss.range.to <= docSize) {
                  anchors.push({
                    id: iss.id,
                    from: iss.range.from,
                    to: iss.range.to,
                    category: iss.category,
                    status: (iss.status as 'pending' | 'applied' | 'dismissed') || 'pending',
                  })
                }
              }

              return {
                decorations: buildDecorations(newEditorState.doc, anchors, selectedId),
                anchors,
                invalidatedIssueIds: [],
              }
            }

            if (meta?.type === 'DISMISSING') {
              const updatedAnchors = oldPluginState.anchors.map(a =>
                a.id === meta.issueId ? { ...a, status: 'dismissed' as const } : a
              )
              const selectedId = useReviewIssueStore.getState().selectedIssueId
              return {
                ...oldPluginState,
                anchors: updatedAnchors,
                decorations: buildDecorations(newEditorState.doc, updatedAnchors, selectedId),
                invalidatedIssueIds: [],
              }
            }

            if (!tr.docChanged) {
              const currentSelected = useReviewIssueStore.getState().selectedIssueId
              // Rebuild decorations if selection changed
              return {
                ...oldPluginState,
                decorations: buildDecorations(newEditorState.doc, oldPluginState.anchors, currentSelected),
                invalidatedIssueIds: [],
              }
            }

            // Check if this transaction is a full document reload/replacement (e.g. setContent or doc switch)
            const isFullDocReplacement =
              Boolean(tr.getMeta('preventUpdate')) ||
              Boolean(tr.getMeta('isProgrammaticUpdate')) ||
              tr.steps.some(step => {
                let isFull = false
                step.getMap().forEach((oldStart, oldEnd) => {
                  if (oldStart === 0 && oldEnd >= _oldEditorState.doc.content.size) {
                    isFull = true
                  }
                })
                return isFull
              })

            if (isFullDocReplacement) {
              const activeIssues = getActiveChapterIssues()
              const selectedId = useReviewIssueStore.getState().selectedIssueId
              const validAnchors: ActiveIssueAnchor[] = []
              for (const iss of activeIssues) {
                if (iss.range && iss.range.from < iss.range.to && iss.range.to <= newEditorState.doc.content.size) {
                  validAnchors.push({
                    id: iss.id,
                    from: iss.range.from,
                    to: iss.range.to,
                    category: iss.category,
                    status: (iss.status as 'pending' | 'applied' | 'dismissed') || 'pending',
                  })
                }
              }
              return {
                decorations: buildDecorations(newEditorState.doc, validAnchors, selectedId),
                anchors: validAnchors,
                invalidatedIssueIds: [],
              }
            }

            // Document changed: map decorations and check for intersections
            const invalidated: string[] = []
            const newAnchors: ActiveIssueAnchor[] = []

            for (const anchor of oldPluginState.anchors) {
              // If this anchor is the one currently being applied or reverted via command, update range & status
              if (
                (meta?.type === 'APPLYING' || meta?.type === 'REVERTING') &&
                meta.issueId === anchor.id
              ) {
                const targetLen =
                  meta.type === 'APPLYING'
                    ? (meta.replacementLength ?? 0)
                    : (meta.originalLength ?? 0)
                const newTo = anchor.from + targetLen
                if (anchor.from < newTo && newTo <= newEditorState.doc.content.size) {
                  newAnchors.push({
                    ...anchor,
                    from: anchor.from,
                    to: newTo,
                    status: meta.type === 'APPLYING' ? 'applied' : 'pending',
                  })
                }
                continue
              }

              let isStale = false

              // Check if any step in tr.steps intersects [anchor.from, anchor.to]
              for (const step of tr.steps) {
                const stepMap = step.getMap()
                stepMap.forEach((oldStart, oldEnd) => {
                  // Direct overlap or containment check
                  if (Math.max(oldStart, anchor.from) < Math.min(oldEnd, anchor.to)) {
                    isStale = true
                  }
                  // Also handle pure insertion strictly inside the anchor
                  if (oldStart === oldEnd && oldStart > anchor.from && oldStart < anchor.to) {
                    isStale = true
                  }
                })
                if (isStale) break
              }

              if (isStale) {
                invalidated.push(anchor.id)
              } else {
                const newFrom = tr.mapping.map(anchor.from)
                const newTo = tr.mapping.map(anchor.to)
                if (newFrom < newTo && newTo <= newEditorState.doc.content.size) {
                  newAnchors.push({
                    ...anchor,
                    from: newFrom,
                    to: newTo,
                  })
                } else {
                  invalidated.push(anchor.id)
                }
              }
            }

            if (meta?.type === 'APPLYING' || meta?.type === 'REVERTING') {
              const alreadyHandled = newAnchors.some(a => a.id === meta.issueId)
              if (!alreadyHandled) {
                const issue = useReviewIssueStore.getState().issues.find(i => i.id === meta.issueId)
                if (issue && issue.range) {
                  const targetLen =
                    meta.type === 'APPLYING'
                      ? (meta.replacementLength ?? 0)
                      : (meta.originalLength ?? 0)
                  const newTo = issue.range.from + targetLen
                  if (issue.range.from < newTo && newTo <= newEditorState.doc.content.size) {
                    newAnchors.push({
                      id: issue.id,
                      from: issue.range.from,
                      to: newTo,
                      category: issue.category,
                      status: meta.type === 'APPLYING' ? 'applied' : 'pending',
                    })
                  }
                }
              }
            }

            const selectedId = useReviewIssueStore.getState().selectedIssueId
            return {
              decorations: buildDecorations(newEditorState.doc, newAnchors, selectedId),
              anchors: newAnchors,
              invalidatedIssueIds: invalidated,
            }
          },
        },

        props: {
          decorations(state) {
            return reviewPluginKey.getState(state)?.decorations ?? DecorationSet.empty
          },

          handleClick(_view, _pos, event) {
            const target = event.target as HTMLElement | null
            const highlight = target?.closest('.margin-review-highlight, .margin-review-badge') as HTMLElement | null
            if (highlight && highlight.dataset.reviewId) {
              useReviewIssueStore.getState().setSelectedIssueId(highlight.dataset.reviewId)
              return true
            }
            return false
          },
        },

        appendTransaction(_transactions, _oldState, newState) {
          const pluginState = reviewPluginKey.getState(newState)
          if (!pluginState) return null

          // Update store outside of apply reducer
          if (pluginState.invalidatedIssueIds.length > 0) {
            const ids = [...pluginState.invalidatedIssueIds]
            if (staleTimeout) {
              clearTimeout(staleTimeout)
            }
            staleTimeout = setTimeout(() => {
              staleTimeout = null
              for (const id of ids) {
                const cur = useReviewIssueStore.getState().issues.find(i => i.id === id)
                if (cur && cur.status !== 'stale') {
                  useReviewIssueStore.getState().resolveIssue(id, 'stale')
                }
              }
            }, 0)
          }

          // Update ranges in store if they shifted
          if (pluginState.anchors.length > 0) {
            setTimeout(() => {
              for (const a of pluginState.anchors) {
                const cur = useReviewIssueStore.getState().issues.find(i => i.id === a.id)
                if (cur && (!cur.range || cur.range.from !== a.from || cur.range.to !== a.to)) {
                  useReviewIssueStore.getState().updateIssueRange(a.id, { from: a.from, to: a.to })
                }
              }
            }, 0)
          }

          return null
        },
      }),
    ]
  },
})

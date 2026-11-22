import { create } from 'zustand'
import type { Editor } from '@tiptap/core'
import { resolveIssueAnchor } from '../lib/anchorResolver'
import { normalizeWorkspaceKey } from '../lib/sessionRestoration'

export interface ReviewSourceRef {
  file: string
  excerpt?: string
  line_hint?: number
}

export interface ReviewIssue {
  id: string
  chapter: string
  category: string
  diagnosis: string
  prefix: string
  exact_quote: string
  suffix: string
  suggested_replacement: string
  status: 'pending' | 'applied' | 'dismissed' | 'stale'
  range?: { from: number; to: number } | null
  lastTelemetryLog?: any | null
  source_ref?: ReviewSourceRef | string | null
  /** Every suggestion offered for this issue, oldest first; absent until the first revision. */
  history?: SuggestionVersion[]
  historyIndex?: number
}

/** Where a suggestion applies; a regenerated suggestion may cover different words. */
export interface IssueSpan {
  prefix: string
  exact_quote: string
  suffix: string
}

/** One suggestion in an issue's history, with the span it replaces. */
export interface SuggestionVersion extends IssueSpan {
  suggested_replacement: string
  /** 'alternative' is another option the review kept, in the model's order after its pick. */
  source: 'original' | 'alternative' | 'regenerate' | 'refine'
  guidance?: string
}

/**
 * A Regenerate/Refine request still running for an issue, or 'ready' once its result arrived
 * while the issue's dialog was closed and the author has not looked at it yet.
 */
export type RevisionStatus = 'regenerate' | 'refine' | 'ready'

/** Oldest suggestions are dropped beyond this, but the original is always kept. */
export const MAX_SUGGESTION_HISTORY = 20

function currentVersion(iss: ReviewIssue): SuggestionVersion {
  return {
    suggested_replacement: iss.suggested_replacement,
    prefix: iss.prefix,
    exact_quote: iss.exact_quote,
    suffix: iss.suffix,
    source: 'original',
  }
}

/** Seeds an issue's history with the alternatives the review kept, so the author can switch without regenerating. */
export function withReviewAlternatives(issue: ReviewIssue, alternatives: unknown): ReviewIssue {
  if (!Array.isArray(alternatives)) return issue
  const versions: SuggestionVersion[] = alternatives
    .filter(
      (a: any) => a && typeof a.suggested_replacement === 'string' && a.suggested_replacement && typeof a.exact_quote === 'string'
    )
    .map((a: any) => ({
      suggested_replacement: a.suggested_replacement,
      prefix: a.prefix ?? '',
      exact_quote: a.exact_quote,
      suffix: a.suffix ?? '',
      source: 'alternative',
    }))
  if (versions.length === 0) return issue
  return { ...issue, history: [currentVersion(issue), ...versions], historyIndex: 0 }
}

export interface ReviewState {
  issues: ReviewIssue[]
  selectedIssueId: string | null
  selectedCategory: string | null
  isReviewing: boolean
  reviewProgress: string | null
  reviewError: string | null
  maxIssues: number
  promptInput: string
  activeWorkspaceKey: string | null
  isReviewModeActive: boolean
  reviewAuthorGoal: string | null
  reviewContextFiles: string[]
  reviewReferenceChapters: string[]
  reviewThinkingText: string
  reviewPrompt: string | null
  reviewLogId: string | null
  lastReviewTelemetryLog: any | null
  reviewSessionId: string | null
  /** By issue id; not persisted, since a reload drops the requests themselves. */
  revisionStatus: Record<string, RevisionStatus>

  // Actions
  setIsReviewModeActive: (active: boolean) => void
  setPromptInput: (prompt: string) => void
  setReviewPrompt: (prompt: string | null) => void
  setReviewLogId: (id: string | null) => void
  setLastReviewTelemetryLog: (log: any | null) => void
  setReviewSessionId: (id: string | null) => void
  setMaxIssues: (n: number) => void
  setReviewAuthorGoal: (goal: string | null) => void
  setReviewContextFiles: (files: string[]) => void
  setReviewReferenceChapters: (files: string[]) => void
  setReviewThinkingText: (text: string) => void
  setSelectedCategory: (cat: string | null) => void
  setSelectedIssueId: (id: string | null) => void
  setRevisionStatus: (id: string, status: RevisionStatus | null) => void
  setIssues: (issues: ReviewIssue[]) => void
  addIssues: (issues: ReviewIssue[]) => void
  resolveIssue: (id: string, status: 'pending' | 'applied' | 'dismissed' | 'stale') => void
  updateIssueReplacement: (
    id: string,
    newReplacement: string,
    telemetryLog?: any | null,
    span?: IssueSpan
  ) => void
  /** Appends a regenerated or refined suggestion to the history and makes it current. */
  addSuggestionVersion: (
    id: string,
    version: SuggestionVersion,
    telemetryLog?: any | null
  ) => void
  /** Makes an earlier (or later) suggestion from the history current again. */
  selectSuggestionVersion: (id: string, index: number) => void
  updateIssueRange: (id: string, range: { from: number; to: number } | null) => void
  clearAllIssues: () => void
  clearChapterIssues: (chapter: string) => void
  setIsReviewing: (val: boolean) => void
  setReviewProgress: (msg: string | null) => void
  setReviewError: (err: string | null) => void

  // Persistence & Document synchronization
  setActiveWorkspaceKey: (key: string) => void
  restoreReviewState: (workspaceKey?: string | null) => void
  saveReviewState: () => void
  handleDocumentRename: (oldPath: string, newPath: string) => void
  handleDocumentDelete: (deletedPath: string) => void
  reanchorActiveIssues: (editor: Editor, activeFilePath: string) => void
}

function getStorageKey(workspaceKey?: string | null): string {
  const normKey = normalizeWorkspaceKey(workspaceKey)
  return `margin-review-state::${normKey}`
}

function persistState(state: {
  issues: ReviewIssue[]
  selectedCategory: string | null
  promptInput: string
  maxIssues: number
  activeWorkspaceKey: string | null
  reviewAuthorGoal: string | null
  reviewContextFiles: string[]
  reviewReferenceChapters: string[]
  reviewThinkingText: string
  reviewPrompt: string | null
  reviewLogId: string | null
  reviewSessionId: string | null
  lastReviewTelemetryLog: any | null
}) {
  try {
    const key = getStorageKey(state.activeWorkspaceKey)
    const payload = {
      issues: state.issues,
      selectedCategory: state.selectedCategory,
      promptInput: state.promptInput,
      maxIssues: state.maxIssues,
      reviewAuthorGoal: state.reviewAuthorGoal,
      reviewContextFiles: state.reviewContextFiles,
      reviewReferenceChapters: state.reviewReferenceChapters,
      reviewThinkingText: state.reviewThinkingText,
      reviewPrompt: state.reviewPrompt,
      reviewLogId: state.reviewLogId,
      reviewSessionId: state.reviewSessionId,
      lastReviewTelemetryLog: state.lastReviewTelemetryLog,
    }
    localStorage.setItem(key, JSON.stringify(payload))
  } catch (e) {
    console.warn('Failed to persist review state:', e)
  }
}

export const useReviewIssueStore = create<ReviewState>((set, get) => ({
  issues: [],
  selectedIssueId: null,
  selectedCategory: 'all',
  isReviewing: false,
  reviewProgress: null,
  reviewError: null,
  maxIssues: 10,
  promptInput: '',
  activeWorkspaceKey: null,
  isReviewModeActive: false,
  reviewAuthorGoal: null,
  reviewContextFiles: [],
  reviewReferenceChapters: [],
  reviewThinkingText: '',
  reviewPrompt: null,
  reviewLogId: null,
  lastReviewTelemetryLog: null,
  reviewSessionId: null,
  revisionStatus: {},

  setIsReviewModeActive: (active: boolean) => {
    set({ isReviewModeActive: active })
  },

  setPromptInput: (prompt: string) => {
    set({ promptInput: prompt })
    persistState(get())
  },

  setReviewPrompt: (prompt: string | null) => {
    set({ reviewPrompt: prompt })
    persistState(get())
  },

  setReviewLogId: (id: string | null) => {
    set({ reviewLogId: id })
    persistState(get())
  },

  setLastReviewTelemetryLog: (log: any | null) => {
    set({ lastReviewTelemetryLog: log })
    persistState(get())
  },

  setReviewSessionId: (id: string | null) => {
    set({ reviewSessionId: id })
    persistState(get())
  },

  setMaxIssues: (n: number) => {
    const valid = Math.max(1, Math.min(50, n || 10))
    set({ maxIssues: valid })
    persistState(get())
  },

  setReviewAuthorGoal: (goal: string | null) => {
    set({ reviewAuthorGoal: goal })
    persistState(get())
  },

  setReviewContextFiles: (files: string[]) => {
    set({ reviewContextFiles: files })
    persistState(get())
  },

  setReviewReferenceChapters: (files: string[]) => {
    set({ reviewReferenceChapters: files })
    persistState(get())
  },

  setReviewThinkingText: (text: string) => {
    set({ reviewThinkingText: text })
    persistState(get())
  },

  setSelectedCategory: (cat: string | null) => {
    set({ selectedCategory: cat })
    persistState(get())
  },

  setSelectedIssueId: (id: string | null) => {
    const previous = get().selectedIssueId
    const revisions = get().revisionStatus
    set({ selectedIssueId: id })
    // Opening an issue whose new suggestion was waiting means it has now been seen
    if (id && revisions[id] === 'ready') {
      get().setRevisionStatus(id, null)
    } else if ((id && revisions[id]) || (previous && revisions[previous])) {
      // Badges hide while their dialog is open, so redraw when one opens or closes
      const liveEditor = typeof window !== 'undefined' ? (window as any).__marginEditor : null
      liveEditor?.commands.syncReviewDecorations?.()
    }
  },

  setRevisionStatus: (id: string, status: RevisionStatus | null) => {
    const current = get().revisionStatus
    if ((current[id] ?? null) === status) return
    const next = { ...current }
    if (status) next[id] = status
    else delete next[id]
    set({ revisionStatus: next })
    // The highlights show this state, so redraw them
    const liveEditor = typeof window !== 'undefined' ? (window as any).__marginEditor : null
    liveEditor?.commands.syncReviewDecorations?.()
  },

  setIssues: (newIssues: ReviewIssue[]) => {
    const max = get().maxIssues
    const capped = newIssues.slice(0, max)
    const currentCat = get().selectedCategory
    set({
      issues: capped,
      selectedIssueId: null,
      selectedCategory: currentCat && currentCat !== 'all' ? currentCat : 'all',
    })
    persistState(get())
  },

  addIssues: (newIssues: ReviewIssue[]) => {
    const current = get().issues
    const max = get().maxIssues
    const combined = [...current]
    for (const item of newIssues) {
      if (!combined.some(i => i.id === item.id)) {
        combined.push(item)
      }
    }
    const capped = combined.slice(0, max)
    set({ issues: capped })
    persistState(get())
  },

  resolveIssue: (id: string, status: 'pending' | 'applied' | 'dismissed' | 'stale') => {
    set(state => ({
      issues: state.issues.map(iss => iss.id === id ? { ...iss, status } : iss),
      selectedIssueId: (status === 'applied' || status === 'dismissed') && state.selectedIssueId === id
        ? null
        : state.selectedIssueId,
    }))
    persistState(get())
  },

  updateIssueReplacement: (
    id: string,
    newReplacement: string,
    telemetryLog?: any | null,
    span?: IssueSpan
  ) => {
    set(state => ({
      issues: state.issues.map(iss => {
        if (iss.id !== id) return iss
        // Keep hand edits on the history entry being shown, so navigating away and back keeps them
        const index = iss.historyIndex ?? 0
        const history = iss.history?.map((v, i) =>
          i === index ? { ...v, suggested_replacement: newReplacement, ...(span ?? {}) } : v
        )
        return {
          ...iss,
          suggested_replacement: newReplacement,
          // A new span invalidates the stored range until it is re-anchored
          ...(span ? { ...span, range: null } : {}),
          ...(telemetryLog !== undefined ? { lastTelemetryLog: telemetryLog } : {}),
          ...(history ? { history } : {}),
        }
      }),
    }))
    persistState(get())
  },

  addSuggestionVersion: (id: string, version: SuggestionVersion, telemetryLog?: any | null) => {
    set(state => ({
      issues: state.issues.map(iss => {
        if (iss.id !== id) return iss
        let history = [...(iss.history ?? [currentVersion(iss)]), version]
        if (history.length > MAX_SUGGESTION_HISTORY) {
          history = [history[0], ...history.slice(history.length - MAX_SUGGESTION_HISTORY + 1)]
        }
        return {
          ...iss,
          suggested_replacement: version.suggested_replacement,
          prefix: version.prefix,
          exact_quote: version.exact_quote,
          suffix: version.suffix,
          range: null,
          history,
          historyIndex: history.length - 1,
          ...(telemetryLog !== undefined ? { lastTelemetryLog: telemetryLog } : {}),
        }
      }),
    }))
    persistState(get())
  },

  selectSuggestionVersion: (id: string, index: number) => {
    set(state => ({
      issues: state.issues.map(iss => {
        const version = iss.id === id ? iss.history?.[index] : undefined
        if (!version) return iss
        return {
          ...iss,
          suggested_replacement: version.suggested_replacement,
          prefix: version.prefix,
          exact_quote: version.exact_quote,
          suffix: version.suffix,
          range: null,
          historyIndex: index,
        }
      }),
    }))
    persistState(get())
  },

  updateIssueRange: (id: string, range: { from: number; to: number } | null) => {
    set(state => {
      const cur = state.issues.find(iss => iss.id === id)
      if (!cur) return state
      if (!cur.range && !range) return state
      if (cur.range && range && cur.range.from === range.from && cur.range.to === range.to) {
        return state
      }
      return {
        issues: state.issues.map(iss => (iss.id === id ? { ...iss, range } : iss)),
      }
    })
  },

  clearAllIssues: () => {
    set({
      issues: [],
      selectedIssueId: null,
      reviewError: null,
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
      lastReviewTelemetryLog: null,
      reviewSessionId: null,
      selectedCategory: 'all',
    })
    persistState(get())
  },

  clearChapterIssues: (chapter: string) => {
    const norm = chapter.replace(/\\/g, '/')
    const nextIssues = get().issues.filter(i => {
      const iNorm = i.chapter.replace(/\\/g, '/')
      return iNorm !== norm && !iNorm.endsWith(norm) && !norm.endsWith(iNorm)
    })
    set({
      issues: nextIssues,
      selectedIssueId: null,
      reviewPrompt: nextIssues.length === 0 ? null : get().reviewPrompt,
      reviewThinkingText: nextIssues.length === 0 ? '' : get().reviewThinkingText,
      reviewLogId: nextIssues.length === 0 ? null : get().reviewLogId,
    })
    persistState(get())
  },

  setIsReviewing: (val: boolean) => {
    set({ isReviewing: val })
  },

  setReviewProgress: (msg: string | null) => {
    set({ reviewProgress: msg })
  },

  setReviewError: (err: string | null) => {
    set({ reviewError: err })
  },

  setActiveWorkspaceKey: (key: string) => {
    const norm = normalizeWorkspaceKey(key)
    const prev = get().activeWorkspaceKey
    if (prev !== norm) {
      get().restoreReviewState(norm)
      const liveEditor = typeof window !== 'undefined' ? (window as any).__marginEditor : null
      liveEditor?.commands.syncReviewDecorations?.()
    }
    set({ activeWorkspaceKey: norm })
  },

  restoreReviewState: (workspaceKey?: string | null) => {
    const effectiveKey = workspaceKey || get().activeWorkspaceKey
    const key = getStorageKey(effectiveKey)
    try {
      const raw = localStorage.getItem(key)
      if (raw) {
        const parsed = JSON.parse(raw)
        set({
          issues: Array.isArray(parsed.issues) ? parsed.issues : [],
          selectedCategory: parsed.selectedCategory || 'all',
          promptInput: parsed.promptInput || '',
          maxIssues: typeof parsed.maxIssues === 'number' ? parsed.maxIssues : 10,
          activeWorkspaceKey: effectiveKey || null,
          reviewAuthorGoal: parsed.reviewAuthorGoal || null,
          reviewContextFiles: Array.isArray(parsed.reviewContextFiles) ? parsed.reviewContextFiles : [],
          reviewReferenceChapters: Array.isArray(parsed.reviewReferenceChapters)
            ? parsed.reviewReferenceChapters
            : [],
          reviewThinkingText: typeof parsed.reviewThinkingText === 'string' ? parsed.reviewThinkingText : '',
          reviewPrompt: parsed.reviewPrompt || null,
          reviewLogId: parsed.reviewLogId || null,
          reviewSessionId: parsed.reviewSessionId || null,
          lastReviewTelemetryLog: parsed.lastReviewTelemetryLog || null,
        })
        return
      }
    } catch (e) {
      console.warn('Failed to restore review state:', e)
    }
    // Default empty if not found
    set({
      issues: [],
      activeWorkspaceKey: effectiveKey || null,
      reviewAuthorGoal: null,
      reviewContextFiles: [],
      reviewReferenceChapters: [],
      reviewThinkingText: '',
      reviewPrompt: null,
      reviewLogId: null,
      reviewSessionId: null,
      lastReviewTelemetryLog: null,
    })
  },

  saveReviewState: () => {
    persistState(get())
  },

  handleDocumentRename: (oldPath: string, newPath: string) => {
    const normOld = oldPath.replace(/\\/g, '/')
    const normNew = newPath.replace(/\\/g, '/')
    set(state => ({
      issues: state.issues.map(issue => {
        const iNorm = issue.chapter.replace(/\\/g, '/')
        if (iNorm === normOld || iNorm.endsWith(normOld) || normOld.endsWith(iNorm)) {
          return { ...issue, chapter: normNew }
        }
        return issue
      }),
    }))
    persistState(get())
  },

  handleDocumentDelete: (deletedPath: string) => {
    get().clearChapterIssues(deletedPath)
  },

  reanchorActiveIssues: (editor: Editor, activeFilePath: string) => {
    if (!editor || !activeFilePath) return
    const normPath = activeFilePath.replace(/\\/g, '/')
    const currentIssues = get().issues
    let changed = false

    const updated = currentIssues.map(issue => {
      const iNorm = issue.chapter.replace(/\\/g, '/')
      const matchesChapter = iNorm === normPath || iNorm.endsWith(normPath) || normPath.endsWith(iNorm)
      if (!matchesChapter) {
        return issue
      }

      const isApplied = issue.status === 'applied'
      const targetQuote = isApplied ? issue.suggested_replacement : issue.exact_quote
      const match = resolveIssueAnchor(editor, issue.prefix, targetQuote, issue.suffix)
      if (match) {
        const rangeChanged = !issue.range || issue.range.from !== match.from || issue.range.to !== match.to
        const statusChanged = issue.status === 'stale'
        if (rangeChanged || statusChanged) {
          changed = true
          return {
            ...issue,
            range: match,
            status: statusChanged ? (isApplied ? ('applied' as const) : ('pending' as const)) : issue.status,
          }
        }
      }
      return issue
    })

    if (changed) {
      set({ issues: updated })
      persistState(get())
    }
  },
}))

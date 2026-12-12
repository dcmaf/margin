import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { useEditorStore } from '../../stores/editorStore'
import { alignedUnitLines, docUnits, type BlockToken } from '../../lib/paragraphLines'

/**
 * Review mode: each paragraph (and list item, and paragraph of a quote) shows its number in the
 * left margin: the file line it starts on, as reviews cite it ("paragraph 209"). Purely a node
 * decoration (a data attribute drawn by CSS): the document and the Markdown file are untouched.
 */

/** Wait after typing before renumbering, so numbering never runs on every keystroke. */
export const RENUMBER_DELAY_MS = 300

interface NumbersState {
  /** File line per numbered block, or null when numbers are off or do not line up */
  lines: number[] | null
  decorations: DecorationSet
}

interface NumbersMeta {
  lines: number[] | null
}

export const paragraphNumbersKey = new PluginKey<NumbersState>('paragraphNumbers')

function buildDecorations(doc: ProseMirrorNode, lines: number[] | null): DecorationSet {
  const units = docUnits(doc)
  if (!lines || lines.length !== units.length) return DecorationSet.empty
  return DecorationSet.create(doc, units.map(({ pos, node }, i) => Decoration.node(pos, pos + node.nodeSize, {
    class: 'margin-para-num',
    'data-para-line': String(lines[i]),
  })))
}

interface MarkdownStorage {
  markdown?: {
    getMarkdown: () => string
    // The editor's own markdown-it instance, so the source is split exactly as the editor parsed it
    parser?: { md?: { parse: (src: string, env: object) => BlockToken[] } }
  }
}

/** The lines to show for the open document now, or null outside review mode. */
export function currentParagraphLines(editor: Editor): number[] | null {
  const store = useEditorStore.getState()
  if (store.mode !== 'review') return null
  const markdown = (editor.storage as unknown as MarkdownStorage).markdown
  const md = markdown?.parser?.md
  if (!md) return null
  const tokens = (text: string | undefined) => (typeof text === 'string' ? md.parse(text, {}) : null)
  // The text Margin holds for the file first (what the reviewer read), then the editor's own output
  return alignedUnitLines([() => tokens(store.content), () => tokens(markdown.getMarkdown())], docUnits(editor.state.doc).map(u => u.span))
}

function sameLines(a: number[] | null, b: number[] | null): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

export const ParagraphNumbersExtension = Extension.create({
  name: 'paragraphNumbers',

  addProseMirrorPlugins() {
    // Resolved when the view needs it, never captured at construction
    const getEditor = () => this.editor
    return [
      new Plugin<NumbersState>({
        key: paragraphNumbersKey,
        state: {
          init: () => ({ lines: null, decorations: DecorationSet.empty }),
          apply(tr, prev, _old, state: EditorState): NumbersState {
            const meta = tr.getMeta(paragraphNumbersKey) as NumbersMeta | undefined
            if (meta) return { lines: meta.lines, decorations: buildDecorations(state.doc, meta.lines) }
            if (!tr.docChanged) return prev
            // Until the debounced renumber lands, keep the old numbers where their blocks went
            return { lines: prev.lines, decorations: prev.decorations.map(tr.mapping, tr.doc) }
          },
        },
        props: {
          decorations: state => paragraphNumbersKey.getState(state)?.decorations,
        },
        view: () => {
          let timer: ReturnType<typeof setTimeout> | null = null
          let destroyed = false
          const renumber = () => {
            timer = null
            const editor = getEditor()
            if (destroyed || !editor || editor.isDestroyed) return
            const lines = currentParagraphLines(editor)
            const prev = paragraphNumbersKey.getState(editor.state)
            // Same numbers are skipped only while every one is still drawn: a block replaced whole
            // (an applied change, a reload) loses its mapped decoration though the numbers stay
            const drawn = prev?.decorations.find().length ?? 0
            if (sameLines(lines, prev?.lines ?? null) && drawn === (lines?.length ?? 0)) return
            editor.view.dispatch(editor.state.tr.setMeta(paragraphNumbersKey, { lines } satisfies NumbersMeta).setMeta('addToHistory', false))
          }
          const schedule = (delay: number) => {
            if (timer) clearTimeout(timer)
            timer = setTimeout(renumber, delay)
          }
          // Entering or leaving review mode, or a new file's text, renumbers at once
          const unsubscribe = useEditorStore.subscribe((s, prev) => {
            if (s.mode !== prev.mode || s.currentFilePath !== prev.currentFilePath) schedule(0)
          })
          schedule(0)
          return {
            update: (view, prevState) => {
              if (!view.state.doc.eq(prevState.doc)) schedule(RENUMBER_DELAY_MS)
            },
            destroy: () => {
              destroyed = true
              unsubscribe()
              if (timer) clearTimeout(timer)
            },
          }
        },
      }),
    ]
  },
})

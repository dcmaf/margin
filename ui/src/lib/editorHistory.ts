import type { Editor } from '@tiptap/core'
import type { Plugin } from '@tiptap/pm/state'

/** prosemirror-history exports no reset, so find its plugin by key and hand it a fresh state. */
interface HistoryPluginSpec {
  key?: { key?: string }
  state?: { init: () => unknown }
}

const historySpec = (plugin: Plugin) => plugin.spec as unknown as HistoryPluginSpec

/** Forget undo steps, so Ctrl+Z cannot go back past a programmatic load (or into another file). */
export function clearEditorHistory(editor: Editor): void {
  const plugin = editor.state.plugins.find((p) => historySpec(p).key?.key?.startsWith('history$'))
  const { key, state } = plugin ? historySpec(plugin) : {}
  if (!key || !state) return
  const tr = editor.state.tr
  tr.setMeta(key as unknown as string, { historyState: state.init() })
  tr.setMeta('addToHistory', false)
  tr.setMeta('preventUpdate', true)
  editor.view.dispatch(tr)
}

interface WorkspaceSettingsLike {
  linked_workspace_dir?: string | null
  workspace_profiles?: Array<{ name: string; path: string }>
}

/**
 * The active workspace's display name: its profile name, else the folder's
 * base name, else the built-in sample workspace. Shared by the file
 * sidebar header and the Export dialog's default title.
 */
export function workspaceDisplayName(settings: WorkspaceSettingsLike | null | undefined): string {
  const linked = settings?.linked_workspace_dir
  if (!linked) return 'sample-workspace'
  const match = (settings?.workspace_profiles ?? []).find((p) => p.path === linked)
  if (match) return match.name
  return linked.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || linked
}

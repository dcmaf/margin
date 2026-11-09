import { describe, expect, it } from 'vitest'
import { workspaceDisplayName } from '../workspaceName'

describe('workspaceDisplayName', () => {
  it('prefers the profile name, then the folder name', () => {
    const profiles = [{ name: 'My Novel', path: 'C:/Writing/novel' }]
    expect(workspaceDisplayName({ linked_workspace_dir: 'C:/Writing/novel', workspace_profiles: profiles })).toBe('My Novel')
    expect(workspaceDisplayName({ linked_workspace_dir: 'C:\\Writing\\short-story\\' })).toBe('short-story')
    expect(workspaceDisplayName({ linked_workspace_dir: '/home/me/notes' })).toBe('notes')
    expect(workspaceDisplayName({ linked_workspace_dir: null })).toBe('sample-workspace')
    expect(workspaceDisplayName(null)).toBe('sample-workspace')
  })
})

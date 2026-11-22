import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AssistTelemetryModal, type AssistLogEntry } from '../AssistTelemetryModal'
import { formatLocalTimestamp, getFailureBadgeInfo } from '../../lib/telemetry'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('AssistTelemetryModal', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.clearAllMocks()
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
    document.querySelectorAll('.animate-scale-in').forEach((el) => {
      el.closest('.fixed')?.remove()
    })
  })

  const sampleDualAgentLog: AssistLogEntry = {
    id: 'simple_test123',
    timestamp: '2026-09-27T20:00:00Z',
    mode: 'edit_write',
    session_id: 'session_abc',
    system_prompt: 'Writer system prompt with guidelines',
    user_prompt: 'Writer user prompt with context',
    output: 'Rewritten draft paragraph content.',
    instruction: 'Make the opening sentence more mysterious',
    selected_text: 'It was a dark night.',
    target_paragraph: 'It was a dark night. The wind howled.',
    ref_files: [{ name: 'style.md', path: 'styles/style.md' }],
    injected_files: ['styles/style.md', 'characters/hero.md', 'lore/world.md'],
    active_filename: 'chapters/chapter-1.md',
    context_window: 8192,
    prompt_tokens: 420,
    completion_tokens: 85,
    total_tokens: 505,
    duration_s: 2.8,
    writer_duration_s: 1.6,
    planner_duration_s: 1.2,
    model_used: 'claude-3-5-sonnet',
    planner_model: 'gemini-1.5-flash',
    planner_system_prompt: 'Planner system instructions',
    planner_user_prompt: 'Planner analyze instruction',
    planner_output: '{"context_needed": ["characters/hero.md"], "refined_query": "Refined directive for writer"}',
    planner_tokens: {
      prompt_tokens: 200,
      completion_tokens: 50,
      total_tokens: 250,
    },
    thinking_output: 'Internal thought trace of generator',
  }

  it('formatLocalTimestamp parses ISO strings properly', () => {
    expect(formatLocalTimestamp('')).toBe('')
    const formatted = formatLocalTimestamp('2026-09-27T20:00:00Z')
    expect(formatted.length).toBeGreaterThan(0)
    expect(formatted).not.toBe('Invalid Date')
  })

  it('renders null when isOpen is false or log is null', () => {
    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={false}
          onClose={() => {}}
          log={sampleDualAgentLog}
        />
      )
    })
    expect(document.body.textContent).not.toContain('Assist Telemetry & Context Inspector')

    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={null}
        />
      )
    })
    expect(document.body.textContent).not.toContain('Assist Telemetry & Context Inspector')
  })

  it('renders modal with correct dimensions, title, tokens, and model breakdown', () => {
    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={sampleDualAgentLog}
        />
      )
    })

    const modalBox = document.body.querySelector('.animate-scale-in')
    expect(modalBox?.className).toContain('w-full')
    expect(modalBox?.className).toContain('max-w-4xl')
    expect(modalBox?.className).toContain('h-[85vh]')

    expect(document.body.textContent).toContain('Assist Telemetry & Context Inspector')
    expect(document.body.textContent).toContain('Make the opening sentence more mysterious')
    // Combined tokens: 505 + 250 = 755
    expect(document.body.textContent).toContain('755 tokens')
    expect(document.body.textContent).toContain('2.80s')
  })

  it('switches between interaction steps and auto-selects tabs', () => {
    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={sampleDualAgentLog}
        />
      )
    })

    // Initially active step is Overview (Context Breakdown)
    expect(document.body.textContent).toContain('Context Breakdown')
    expect(document.body.textContent).toContain('Dual-Agent Coordination Pipeline')
    expect(document.body.textContent).toContain('Refined directive for writer')

    // Click on Planner step
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const plannerStepBtn = buttons.find((b) => b.textContent?.includes('① Planner'))
    expect(plannerStepBtn).toBeDefined()

    act(() => {
      plannerStepBtn?.click()
    })

    // Sub-tab defaults to system prompt for planner
    expect(document.body.textContent).toContain('Planner system instructions')

    // Click User Prompt tab
    const updatedButtons = Array.from(document.body.querySelectorAll('button'))
    const userTabBtn = updatedButtons.find((b) => b.textContent?.includes('User Prompt'))
    act(() => {
      userTabBtn?.click()
    })
    expect(document.body.textContent).toContain('Planner analyze instruction')

    // Click Generator step
    const genStepBtn = updatedButtons.find((b) => b.textContent?.includes('② Generator / Writer'))
    act(() => {
      genStepBtn?.click()
    })
    // Generator should auto-show system prompt or its tab
    expect(document.body.textContent).toContain('Writer system prompt with guidelines')

    // Check Thinking / Reasoning tab in generator
    const genButtons = Array.from(document.body.querySelectorAll('button'))
    const thinkingTabBtn = genButtons.find((b) => b.textContent?.includes('Thinking / Reasoning'))
    expect(thinkingTabBtn).toBeDefined()
    act(() => {
      thinkingTabBtn?.click()
    })
    expect(document.body.textContent).toContain('Internal thought trace of generator')
  })

  it('displays user-tagged, planner-discovered, and pinned files in Context Injected card', () => {
    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={sampleDualAgentLog}
        />
      )
    })

    // User tagged
    expect(document.body.textContent).toContain('@style.md')
    // Planner discovered
    expect(document.body.textContent).toContain('characters/hero.md')
    // Pinned
    expect(document.body.textContent).toContain('lore/world.md')
  })

  it('copies complete JSON telemetry on Copy JSON button click', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, {
      clipboard: {
        writeText: writeTextMock,
      },
    })

    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={sampleDualAgentLog}
        />
      )
    })

    const buttons = Array.from(document.body.querySelectorAll('button'))
    const copyJsonBtn = buttons.find((b) => b.textContent?.includes('Copy JSON'))
    expect(copyJsonBtn).toBeDefined()

    await act(async () => {
      copyJsonBtn?.click()
    })

    expect(writeTextMock).toHaveBeenCalledWith(JSON.stringify(sampleDualAgentLog, null, 2))
  })

  it('displays tool calls tab when tool calls exist', () => {
    const logWithTools: AssistLogEntry = {
      ...sampleDualAgentLog,
      tool_calls: [
        { tool: 'read_file', detail: 'chapters/chapter-1.md', path: 'chapters/chapter-1.md' },
        { tool: 'bash_command', detail: 'git diff' },
      ],
    }

    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={logWithTools}
        />
      )
    })

    // Overview should have Agent Tool Invocations
    expect(document.body.textContent).toContain('Agent Tool Invocations (2)')
    expect(document.body.textContent).toContain('read_file')
    expect(document.body.textContent).toContain('bash_command')

    // Switch to Generator step
    const buttons = Array.from(document.body.querySelectorAll('button'))
    const genStepBtn = buttons.find((b) => b.textContent?.includes('② Generator / Writer'))
    act(() => {
      genStepBtn?.click()
    })

    const genButtons = Array.from(document.body.querySelectorAll('button'))
    const toolsTabBtn = genButtons.find((b) => b.textContent?.includes('Tool Calls (2)'))
    expect(toolsTabBtn).toBeDefined()

    act(() => {
      toolsTabBtn?.click()
    })
    expect(document.body.textContent).toContain('read_file')
    expect(document.body.textContent).toContain('chapters/chapter-1.md')
  })

  it('correctly categorizes failure badge as Thinking Limit Exceeded, Timed Out, or Failed', () => {
    const thinkingLimitLog: AssistLogEntry = {
      ...sampleDualAgentLog,
      success: false,
      output: 'Failure: Review model exhausted token limits during internal reasoning (1338 words generated, budget was ~800 words)',
    }
    const info1 = getFailureBadgeInfo(thinkingLimitLog)
    expect(info1.label).toBe('Thinking Limit Exceeded')
    expect(info1.tooltip).toContain('thinking/reasoning token budget')

    const timeoutLog: AssistLogEntry = {
      ...sampleDualAgentLog,
      success: false,
      output: 'Failure: Request to AI endpoint timed out after inactivity',
    }
    const info2 = getFailureBadgeInfo(timeoutLog)
    expect(info2.label).toBe('Timed Out')

    const genericFailLog: AssistLogEntry = {
      ...sampleDualAgentLog,
      success: false,
      output: 'Failure: Connection refused',
    }
    const info3 = getFailureBadgeInfo(genericFailLog)
    expect(info3.label).toBe('Failed')

    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={thinkingLimitLog}
        />
      )
    })
    const badge = document.body.querySelector('[data-testid="telemetry-failure-badge"]')
    expect(badge).not.toBeNull()
    expect(badge?.textContent).toBe('Thinking Limit Exceeded')
  })

  it('displays specific tool error details and numbered chronological ordering in tools tab', () => {
    const logWithErr: AssistLogEntry = {
      ...sampleDualAgentLog,
      tool_calls: [
        {
          tool: 'margin_get_sanitized_document',
          detail: 'chapters/01-arrival.md',
          timestamp: '2026-10-07T12:00:01Z',
          duration_s: 1.2,
          state: 'done',
        },
        {
          tool: 'margin_audit_physical_continuity',
          detail: 'character: Marcus',
          timestamp: '2026-10-07T12:00:03Z',
          duration_s: 4.5,
          state: 'error',
          error: 'Connection refused: http://localhost:1234/v1/chat/completions',
        },
      ],
    }

    act(() => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={logWithErr}
        />
      )
    })

    // Check Overview tab
    expect(document.body.textContent).toContain('#1')
    expect(document.body.textContent).toContain('#2')
    expect(document.body.textContent).toContain('12:00:01')
    expect(document.body.textContent).toContain('12:00:03')
    expect(document.body.textContent).toContain('Connection refused: http://localhost:1234/v1/chat/completions')

    // Switch to step 2 & tools tab
    const genStepBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('② Generator / Writer')
    )
    act(() => {
      genStepBtn?.click()
    })

    const toolsTabBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tool Calls (2)')
    )
    act(() => {
      toolsTabBtn?.click()
    })

    expect(document.body.textContent).toContain('#1')
    expect(document.body.textContent).toContain('#2')
    expect(document.body.textContent).toContain('Connection refused: http://localhost:1234/v1/chat/completions')
  })

  it('integrates uncensored delegation into Tool Calls tab and does not show separate Uncensored Delegation tab', async () => {
    const log: AssistLogEntry = {
      id: 'log-direct-uncensored',
      mode: 'review_harness',
      timestamp: '2026-10-07T12:00:00Z',
      system_prompt: 'Test system prompt',
      user_prompt: 'Test user prompt',
      output: 'Test output',
      tool_calls: [
        {
          tool: 'margin_get_sanitized_document',
          parameters: {
            relative_path: 'chapters/chapter-1.md',
            question: 'What is the full emotional and physical dynamic in this scene between characters?',
          },
          detail: 'chapters/chapter-1.md',
          state: 'error',
          error: 'Connection timeout after 30000ms',
        },
      ],
    }

    await act(async () => {
      root.render(
        <AssistTelemetryModal
          isOpen={true}
          onClose={() => {}}
          log={log}
        />
      )
    })

    // Uncensored Delegation tab button must NOT exist
    const uncensoredBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Uncensored Delegation')
    )
    expect(uncensoredBtn).toBeUndefined()

    // Click Tool Calls tab directly
    const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Tool Calls (1)')
    )
    expect(toolsBtn).toBeDefined()
    await act(async () => {
      toolsBtn?.click()
    })

    expect(document.body.textContent).toContain('margin_get_sanitized_document')
    expect(document.body.textContent).toContain('relative_path:')
    expect(document.body.textContent).toContain('chapters/chapter-1.md')
    expect(document.body.textContent).toContain('question:')
    expect(document.body.textContent).toContain('What is the full emotional and physical dynamic in this scene between characters?')
    expect(document.body.textContent).toContain('Error Diagnostics:')
    expect(document.body.textContent).toContain('Connection timeout after 30000ms')
    expect(document.body.textContent).toContain('Timed Out')
  })

  it('renders execution sequence flow ribbon, purpose badge, token chips, separate prompt sections, and diff viewer for tool calls with uncensored delegation', async () => {
    const mockDelegations = [
      {
        id: 'del-1',
        session_id: 'session-review-1',
        tool: 'margin_get_sanitized_document',
        file_path: 'chapters/01-arrival.md',
        purpose: 'Sanitizing chapter manuscript for review analysis',
        tokens_in: 450,
        tokens_out: 120,
        total_tokens: 570,
        system_prompt: 'You are an uncensored narrative sanitizer.',
        user_prompt: 'Sanitize paragraph 1 of chapter 1.',
        diff_preview: '--- original\n+++ sanitized\n@@ -1,3 +1,3 @@\n-Explicit text\n+Sanitized text',
        changed_lines_count: 2,
        written_file_content: 'File content written to workspace',
        duration_ms: 320,
        start_time: '2026-10-09T14:00:00.000Z',
        end_time: '2026-10-09T14:00:00.320Z',
        status: 'done',
      },
    ]

    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => mockDelegations,
        }
      }
      return { ok: false }
    })

    const log: AssistLogEntry = {
      id: 'log-review-full',
      session_id: 'session-review-1',
      mode: 'review_harness',
      timestamp: '2026-10-09T14:00:00Z',
      system_prompt: 'Harness system prompt',
      user_prompt: 'Run full review of chapter 1',
      output: 'Review completed',
      tool_calls: [
        {
          tool: 'margin_get_sanitized_document',
          detail: 'chapters/01-arrival.md',
          parameters: { relative_path: 'chapters/01-arrival.md' },
          duration_ms: 320,
          state: 'done',
        },
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      // Switch to Tool Calls tab
      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls (1)')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      // Check Execution Sequence Flow ribbon
      expect(document.body.textContent).toContain('Execution Sequence Flow')
      expect(document.body.textContent).toContain('#1')
      expect(document.body.textContent).toContain('margin_get_sanitized_document')

      // Check Expand All toggle
      expect(document.body.textContent).toContain('Expand All')

      // Check Purpose badge
      expect(document.body.textContent).toContain('Purpose:')
      expect(document.body.textContent).toContain('Sanitizing chapter manuscript for review analysis')

      // Check Token chip
      expect(document.body.textContent).toContain('In: 450')
      expect(document.body.textContent).toContain('Out: 120')
      expect(document.body.textContent).toContain('Total: 570 tok')

      // Check Separate Prompts
      expect(document.body.textContent).toContain('System Prompt')
      expect(document.body.textContent).toContain('User Prompt / Manuscript Context')
      expect(document.body.textContent).toContain('You are an uncensored narrative sanitizer.')
      expect(document.body.textContent).toContain('Sanitize paragraph 1 of chapter 1.')

      // Check Diff Viewer
      expect(document.body.textContent).toContain('Sanitization Diff (2 lines changed)')
      expect(document.body.textContent).toContain('-Explicit text')
      expect(document.body.textContent).toContain('+Sanitized text')

      // Check Written File Content
      expect(document.body.textContent).toContain('File Content Written to Disk')
      expect(document.body.textContent).toContain('File content written to workspace')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('correctly nests endpoint delegations for margin_get_sanitized_document when tool parameters use stringified Arguments or call_mcp_tool wrapper', async () => {
    const mockDelegations = [
      {
        id: 'del-stringified-1',
        session_id: 'session-review-2',
        tool: 'margin_get_sanitized_document',
        file_path: 'chapters/01-arrival.md',
        tier: 'paragraph_sanitization',
        purpose: 'Rewriting intimate passage in chapters/01-arrival.md',
        tokens_in: 320,
        tokens_out: 95,
        total_tokens: 415,
        system_prompt: 'Sanitizer system prompt',
        user_prompt: 'Explicit scene paragraph',
        response_text: 'Sanitized scene paragraph',
        diff_preview: '--- orig\n+++ san\n@@ -1 +1 @@\n-Explicit scene\n+Sanitized scene',
        changed_lines_count: 1,
        status: 'completed',
      },
    ]

    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => mockDelegations,
        }
      }
      return { ok: false }
    })

    const log: AssistLogEntry = {
      id: 'log-review-stringified',
      session_id: 'session-review-2',
      mode: 'review_harness',
      timestamp: '2026-10-09T15:00:00Z',
      system_prompt: 'Harness system prompt',
      user_prompt: 'Review chapter',
      output: 'Done',
      tool_calls: [
        {
          tool: 'call_mcp_tool',
          parameters: {
            ServerName: 'margin-nsfw-bridge',
            ToolName: 'margin_get_sanitized_document',
            Arguments: '{"relative_path":"chapters/01-arrival.md"}',
          },
          detail: 'relative_path: 01-arrival.md',
          path: 'chapters/01-arrival.md',
          state: 'done',
        },
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      // Switch to Tool Calls tab
      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls (1)')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      // Must have Uncensored Endpoint badge
      expect(document.body.textContent).toContain('⚡ Uncensored Endpoint')

      // Must contain nested section with 1 call
      expect(document.body.textContent).toContain('Nested Endpoint Delegations & Sanitizations (1 calls)')
      expect(document.body.textContent).toContain('Paragraph Sanitization (Intimate Scene)')
      expect(document.body.textContent).toContain('Rewriting intimate passage in chapters/01-arrival.md')
      expect(document.body.textContent).toContain('Sanitization Diff (1 lines changed)')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('does not display uncensored delegations or sanitization diffs when NSFW option was disabled for the session', async () => {
    // Other sessions have delegations in the workspace, but this session has none
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn().mockImplementation(async (url: string) => {
      if (typeof url === 'string' && url.includes('session_id=session-disabled-nsfw')) {
        return {
          ok: true,
          json: async () => [],
        }
      }
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => [
            {
              id: 'del-old-session',
              session_id: 'session-old-other',
              tool: 'margin_get_sanitized_document',
              file_path: 'chapters/01-arrival.md',
              tier: 'paragraph_sanitization',
              purpose: 'Old session uncensored sanitization',
              sanitized_text: 'Old sanitized',
              diff_preview: '--- orig\n+++ san\n-Old\n+San',
              changed_lines_count: 1,
            },
          ],
        }
      }
      return { ok: false }
    })

    const log: AssistLogEntry = {
      id: 'log-review-disabled',
      session_id: 'session-disabled-nsfw',
      mode: 'review_harness',
      timestamp: '2026-10-09T16:00:00Z',
      system_prompt: 'Harness system prompt',
      user_prompt: 'Review chapter with NSFW option disabled',
      output: 'Review completed without endpoint',
      tool_calls: [
        {
          tool: 'margin_audit_timeline',
          detail: 'chapters/01-arrival.md',
          parameters: { relative_path: 'chapters/01-arrival.md' },
          duration_ms: 150,
          state: 'done',
        },
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      // Switch to Tool Calls tab
      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      // Must NOT contain Uncensored Endpoint badge or Additional Uncensored Endpoint Delegations from old sessions
      expect(document.body.textContent).not.toContain('⚡ Uncensored Endpoint')
      expect(document.body.textContent).not.toContain('Additional Uncensored Endpoint Delegations')
      expect(document.body.textContent).not.toContain('Old session uncensored sanitization')
      expect(document.body.textContent).not.toContain('Sanitization Diff')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('disables Clear Delegation Cache button when nothing is cached', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (url: any) => {
      if (typeof url === 'string' && url.includes('sanitization-cache-status')) {
        return {
          ok: true,
          json: async () => ({ has_cache: false, cached_files: 0 }),
        } as any
      }
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => [],
        } as any
      }
      return { ok: false } as any
    })

    const log: AssistLogEntry = {
      id: 'log-no-cache',
      session_id: 'session-no-cache',
      mode: 'review_harness',
      timestamp: '2026-10-11T12:00:00Z',
      system_prompt: 'System prompt',
      user_prompt: 'User prompt',
      output: 'Review result',
      tool_calls: [
        {
          tool: 'margin_audit_timeline',
          detail: 'chapters/01.md',
          parameters: { relative_path: 'chapters/01.md' },
          state: 'done',
        },
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      const clearBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Clear Delegation Cache')
      ) as HTMLButtonElement | undefined
      expect(clearBtn).toBeDefined()
      expect(clearBtn?.disabled).toBe(true)
      expect(clearBtn?.getAttribute('title')).toBe('No delegation cache entries to clear')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('enables Clear Delegation Cache button when cache exists and clears cache without error', async () => {
    const originalFetch = globalThis.fetch
    let cacheStatus = { has_cache: true, cached_files: 3 }
    const fetchMock = vi.fn(async (url: any) => {
      if (typeof url === 'string' && url.includes('sanitization-cache-status')) {
        return {
          ok: true,
          json: async () => cacheStatus,
        } as any
      }
      if (typeof url === 'string' && url.includes('clear-sanitization-cache')) {
        cacheStatus = { has_cache: false, cached_files: 0 }
        return {
          ok: true,
          json: async () => ({ success: true, cleared_files: 3 }),
        } as any
      }
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => [],
        } as any
      }
      return { ok: false } as any
    })
    globalThis.fetch = fetchMock

    const log: AssistLogEntry = {
      id: 'log-with-cache',
      session_id: 'session-with-cache',
      mode: 'review_harness',
      timestamp: '2026-10-11T12:00:00Z',
      system_prompt: 'System prompt',
      user_prompt: 'User prompt',
      output: 'Review result',
      tool_calls: [
        {
          tool: 'margin_audit_timeline',
          detail: 'chapters/01.md',
          parameters: { relative_path: 'chapters/01.md' },
          state: 'done',
        },
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      const clearBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Clear Delegation Cache')
      ) as HTMLButtonElement | undefined
      expect(clearBtn).toBeDefined()
      expect(clearBtn?.disabled).toBe(false)
      expect(clearBtn?.getAttribute('title')).toContain('Clear persistent uncensored sanitization')

      // Click the Clear Delegation Cache button
      await act(async () => {
        clearBtn?.click()
      })

      const clearCalls = fetchMock.mock.calls.filter(([url]: any) =>
        typeof url === 'string' && url.includes('clear-sanitization-cache')
      )
      expect(clearCalls.length).toBeGreaterThan(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('reports cached responses with Cached Result badge in telemetry tool calls', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (url: any) => {
      if (typeof url === 'string' && url.includes('sanitization-cache-status')) {
        return {
          ok: true,
          json: async () => ({ has_cache: true, cached_files: 1 }),
        } as any
      }
      if (typeof url === 'string' && url.includes('sanitization-logs')) {
        return {
          ok: true,
          json: async () => [
            {
              id: 'del-cached-1',
              session_id: 'session-cached-test',
              tool: 'margin_audit_timeline',
              file_path: 'chapters/01.md',
              tier: 'timeline_synthesis',
              purpose: 'Cache retrieval for timeline audit',
              status: 'cached',
              cached: true,
              cached_value: '{"events": ["Cached beat 1"]}',
              response_text: '{"events": ["Cached beat 1"]}',
            },
          ],
        } as any
      }
      return { ok: false } as any
    })

    const log: AssistLogEntry = {
      id: 'log-cache-report',
      session_id: 'session-cached-test',
      mode: 'review_harness',
      timestamp: '2026-10-12T08:00:00Z',
      system_prompt: 'System prompt',
      user_prompt: 'User prompt',
      output: 'Review output',
      tool_calls: [
        {
          tool: 'margin_audit_timeline',
          detail: 'chapters/01.md',
          parameters: { relative_path: 'chapters/01.md' },
          state: 'done',
          cached: true,
        } as any,
      ],
    }

    try {
      await act(async () => {
        root.render(
          <AssistTelemetryModal
            isOpen={true}
            onClose={() => {}}
            log={log}
          />
        )
      })

      const toolsBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Tool Calls')
      )
      expect(toolsBtn).toBeDefined()
      await act(async () => {
        toolsBtn?.click()
      })

      // Must display 'Cached responses present' in header
      expect(document.body.textContent).toContain('Cached responses present')

      // Must display '⚡ Cached Result' badge on tool card
      expect(document.body.textContent).toContain('⚡ Cached Result')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})



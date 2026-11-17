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
})

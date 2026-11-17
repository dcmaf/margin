import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { StartReviewConfirmModal } from '../StartReviewConfirmModal'

// @ts-expect-error React act environment flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true

describe('StartReviewConfirmModal', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => {
      root.unmount()
    })
    container.remove()
  })

  it('renders null when isOpen is false', () => {
    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={false}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          pendingCount={2}
          totalCount={3}
        />
      )
    })

    expect(document.body.querySelector('[data-testid="start-review-confirm-modal"]')).toBeNull()
  })

  it('renders application modal with pending and total issue counts', () => {
    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={true}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          pendingCount={2}
          totalCount={5}
        />
      )
    })

    const modal = document.body.querySelector('[data-testid="start-review-confirm-modal"]')
    expect(modal).not.toBeNull()
    expect(modal?.textContent).toContain('Start New Review?')
    expect(modal?.textContent).toContain('2 unresolved review issues')
    expect(modal?.textContent).toContain('out of 5 total')
    expect(modal?.textContent).toContain('replace the existing review issues and reset the queue')
  })

  it('renders appropriate copy when all existing issues are resolved', () => {
    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={true}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          pendingCount={0}
          totalCount={4}
        />
      )
    })

    const modal = document.body.querySelector('[data-testid="start-review-confirm-modal"]')
    expect(modal).not.toBeNull()
    expect(modal?.textContent).toContain('4 issues')
    expect(modal?.textContent).toContain('replace the current review issues and results')
  })

  it('calls onClose when Cancel button is clicked', async () => {
    const handleClose = vi.fn()
    const handleConfirm = vi.fn()

    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={true}
          onClose={handleClose}
          onConfirm={handleConfirm}
          pendingCount={1}
          totalCount={1}
        />
      )
    })

    const cancelBtn = document.body.querySelector('[data-testid="cancel-start-review-btn"]') as HTMLButtonElement
    expect(cancelBtn).not.toBeNull()

    await act(async () => {
      cancelBtn.click()
    })

    expect(handleClose).toHaveBeenCalledTimes(1)
    expect(handleConfirm).not.toHaveBeenCalled()
  })

  it('calls onConfirm and onClose when Start New Review button is clicked', async () => {
    const handleClose = vi.fn()
    const handleConfirm = vi.fn()

    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={true}
          onClose={handleClose}
          onConfirm={handleConfirm}
          pendingCount={3}
          totalCount={3}
        />
      )
    })

    const confirmBtn = document.body.querySelector('[data-testid="confirm-start-review-btn"]') as HTMLButtonElement
    expect(confirmBtn).not.toBeNull()

    await act(async () => {
      confirmBtn.click()
    })

    expect(handleConfirm).toHaveBeenCalledTimes(1)
    expect(handleClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape key press and backdrop click', async () => {
    const handleClose = vi.fn()

    act(() => {
      root.render(
        <StartReviewConfirmModal
          isOpen={true}
          onClose={handleClose}
          onConfirm={vi.fn()}
          pendingCount={1}
          totalCount={1}
        />
      )
    })

    const modal = document.body.querySelector('[data-testid="start-review-confirm-modal"]') as HTMLElement
    expect(modal).not.toBeNull()

    // Test Escape key
    await act(async () => {
      modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(handleClose).toHaveBeenCalledTimes(1)

    // Test backdrop click
    await act(async () => {
      modal.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(handleClose).toHaveBeenCalledTimes(2)
  })
})

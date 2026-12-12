interface InputResizeHandleProps {
  testId: string
  onPointerDown: (e: React.PointerEvent<HTMLElement>) => void
  onReset: () => void
}

/** A thin bar on an input's top edge: drag up for a taller input, double-click to fit the text again. */
export function InputResizeHandle({ testId, onPointerDown, onReset }: InputResizeHandleProps) {
  return (
    <div
      data-testid={testId}
      role="separator"
      aria-orientation="horizontal"
      aria-label="Drag to resize the input; double-click to reset"
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      className="absolute -top-1 left-4 right-4 h-2 cursor-row-resize group z-10 touch-none"
    >
      <div className="mx-auto mt-[3px] h-[3px] w-8 rounded-full bg-[var(--border)] opacity-0 group-hover:opacity-100 group-hover:bg-[var(--text-muted)] transition-opacity duration-200" />
    </div>
  )
}

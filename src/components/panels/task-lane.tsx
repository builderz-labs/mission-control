'use client'

import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'

const laneClass = 'flex-1 min-w-0 px-2.5 pt-2.5 min-h-32 h-full overflow-y-auto'
// SSR and hydration both start with a bounded window. Legacy clients then fall back.
const subscribe = () => () => {}
const canMeasure = () => typeof ResizeObserver !== 'undefined'
const serverSnapshot = () => true

export const TASK_LANE_THRESHOLD = 40
const estimate = 160
const overscan = 3

interface TaskLaneProps<T> {
  tasks: readonly T[]
  children: (task: T) => ReactNode
  empty?: ReactNode
  revealId?: number
  renderAll?: boolean
}

function rowAt(offsets: number[], y: number) {
  let lo = 0
  let hi = offsets.length - 1
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (offsets[mid] <= y) lo = mid
    else hi = mid
  }
  return lo
}

/** The column owns drops. Keep cards in normal flow so text can grow freely. */
export function TaskLane<T extends { id: number }>({ tasks, children, empty, revealId, renderAll }: TaskLaneProps<T>) {
  const lane = useRef<HTMLDivElement>(null)
  const measurable = useSyncExternalStore(subscribe, canMeasure, serverSnapshot)
  const virtual = tasks.length > TASK_LANE_THRESHOLD && measurable && !renderAll
  const [viewport, setViewport] = useState({ top: 0, height: 640 })
  const [heights, setHeights] = useState(new Map<number, number>())
  const [focused, setFocused] = useState<number>()
  const [dragging, setDragging] = useState<number>()
  const atBottom = useRef(false)
  const control = useRef<HTMLElement | null>(null)

  const offsets = useMemo(() => {
    const result = [0]
    if (virtual) {
      for (const task of tasks) result.push(result[result.length - 1] + (heights.get(task.id) ?? estimate))
    }
    return result
  }, [tasks, heights, virtual])

  const start = virtual ? Math.max(0, rowAt(offsets, viewport.top) - overscan) : 0
  const end = virtual ? Math.min(tasks.length, rowAt(offsets, viewport.top + viewport.height) + overscan + 1) : tasks.length
  const focusIndex = focused === undefined ? -1 : tasks.findIndex(task => task.id === focused)
  const dragIndex = dragging === undefined ? -1 : tasks.findIndex(task => task.id === dragging)

  // A jump to the end can replace estimates with much taller cards in one frame.
  useLayoutEffect(() => {
    const root = lane.current!
    if (virtual && atBottom.current && end === tasks.length) root.scrollTop = root.scrollHeight
  }, [virtual, end, tasks.length, heights])

  useLayoutEffect(() => {
    if (!virtual || !canMeasure()) return
    const root = lane.current!
    const observer = new ResizeObserver(entries => {
      const measured = new Map<number, number>()
      for (const { target } of entries) {
        if (target === root) {
          setViewport({ top: root.scrollTop, height: root.clientHeight })
        } else if (target instanceof HTMLElement && root.contains(target)) {
          // Include the gap, and ignore transforms on the draggable child.
          if (target.offsetHeight) measured.set(Number(target.dataset.taskRow), target.offsetHeight)
        }
      }
      if (measured.size) {
        setHeights(previous => {
          let next = previous
          for (const [id, height] of measured) {
            if (previous.get(id) === height) continue
            if (next === previous) next = new Map(previous)
            next.set(id, height)
          }
          return next
        })
      }
    })
    observer.observe(root)
    root.querySelectorAll('[data-task-row]').forEach(row => observer.observe(row))
    return () => observer.disconnect()
  }, [virtual, tasks, start, end, focusIndex, dragIndex])

  // Moving a keyed DOM node can drop focus even when React retains the node.
  useLayoutEffect(() => {
    const node = control.current
    if (focusIndex < 0 || !node || !lane.current?.contains(node)) return
    if (document.activeElement === document.body) node.focus({ preventScroll: true })
    if (document.activeElement === node) node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [focusIndex])

  function renderRow(task: T, index: number) {
    return (
      <div
        key={task.id}
        data-task-row={task.id}
        role="listitem"
        aria-posinset={index + 1}
        aria-setsize={tasks.length}
        className="min-w-0 pb-2.5 [overflow-wrap:anywhere]"
        onFocus={event => {
          control.current = event.target
          setFocused(task.id)
        }}
        onBlur={() => {
          control.current = null
          setFocused(undefined)
        }}
        onDragStart={() => setDragging(task.id)}
        onDragEnd={() => setDragging(undefined)}
      >
        {children(task)}
      </div>
    )
  }

  if (!virtual) {
    return <div ref={lane} role={tasks.length ? 'list' : undefined} className={laneClass}>{tasks.length ? tasks.map(renderRow) : empty}</div>
  }

  // Native Tab and Shift+Tab must enter through the real first and last cards.
  const indices = new Set([0, tasks.length - 1])
  for (let i = start; i < end; i++) indices.add(i)
  // Preserve native Tab/Shift+Tab even after scrolling away from the focused card.
  if (focusIndex >= 0) {
    for (let i = Math.max(0, focusIndex - 1); i <= Math.min(tasks.length - 1, focusIndex + 1); i++) indices.add(i)
  }
  if (dragIndex >= 0) indices.add(dragIndex)
  const revealIndex = revealId == null ? -1 : tasks.findIndex(task => task.id === revealId)
  if (revealIndex >= 0) indices.add(revealIndex)

  const rows: ReactNode[] = []
  let cursor = 0
  function spacer(until: number) {
    if (cursor < until) {
      rows.push(<div aria-hidden key={`gap-${cursor}`} style={{ height: offsets[until] - offsets[cursor] }} />)
    }
  }
  for (const index of Array.from(indices).sort((a, b) => a - b)) {
    spacer(index)
    rows.push(renderRow(tasks[index], index))
    cursor = index + 1
  }
  spacer(tasks.length)

  return (
    <div
      ref={lane}
      role="list"
      className={laneClass}
      onScroll={event => {
        const root = event.currentTarget
        atBottom.current = root.scrollTop > 0 && root.scrollHeight - root.clientHeight - root.scrollTop <= 1
        setViewport({ top: root.scrollTop, height: root.clientHeight })
      }}
    >
      {rows}
    </div>
  )
}

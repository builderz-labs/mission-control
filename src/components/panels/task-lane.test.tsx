import { renderToString } from 'react-dom/server'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskLane } from './task-lane'

const tasks = Array.from({ length: 1000 }, (_, id) => ({ id }))
const card = ({ id }: { id: number }) => <button key={id} draggable>{id}</button>
let resize: ResizeObserverCallback

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('maps small lanes directly, preserves the empty state and falls back without observation', () => {
  const view = render(<TaskLane tasks={tasks.slice(0, 40)}>{card}</TaskLane>)
  expect(view.container.querySelectorAll('button')).toHaveLength(40)
  view.rerender(<TaskLane tasks={tasks.slice(0, 41)}>{card}</TaskLane>)
  expect(view.container.querySelectorAll('button').length).toBeLessThan(41)
  view.rerender(<TaskLane tasks={tasks.slice(0, 0)} empty="Drop here">{card}</TaskLane>)
  expect(view.getByText('Drop here')).toBeVisible()
  vi.stubGlobal('ResizeObserver', undefined)
  view.rerender(<TaskLane tasks={tasks}>{card}</TaskLane>)
  expect(view.container.querySelectorAll('button')).toHaveLength(1000)
})

it('bounds the same thousand cards to the viewport plus three rows on each side', () => {
  const view = render(<div>{tasks.map(card)}</div>)
  const count = () => view.container.querySelectorAll('button').length
  expect(count()).toBe(1000)
  view.rerender(<TaskLane tasks={tasks}>{card}</TaskLane>)
  const lane = view.container.firstElementChild!
  Object.defineProperty(lane, 'clientHeight', { value: 639 })
  fireEvent.scroll(lane, { target: { scrollTop: 500 * 160 } })
  expect(count()).toBe(12) // four visible, six overscan and two tab entry points
  expect(view.getByText('0')).toBeInTheDocument()
  expect(view.getByText('999')).toBeInTheDocument()
  expect(view.getByText('497')).toBeVisible()
  expect(view.getByText('506')).toBeVisible()
  expect(view.queryByText('496')).toBeNull()
  expect(view.queryByText('507')).toBeNull()
})

it('uses changed row heights by ID after reorder and a viewport resize', () => {
  const view = render(<TaskLane tasks={tasks}>{card}</TaskLane>)
  const lane = view.container.firstElementChild!
  const row = view.getByText('1').parentElement!
  Object.defineProperty(row, 'offsetHeight', { value: 960 })
  Object.defineProperty(lane, 'clientHeight', { value: 320 })
  act(() => resize([{ target: row }, { target: lane }] as ResizeObserverEntry[], {} as ResizeObserver))
  expect(view.queryByText('5')).toBeNull()
  view.rerender(<TaskLane tasks={[...tasks.slice(2), ...tasks.slice(0, 2)]}>{card}</TaskLane>)
  expect(view.getByText('7')).toBeVisible()
  fireEvent.scroll(lane, { target: { scrollTop: 999 * 160 + 750 } })
  expect(view.getByText('1')).toBeVisible()
})

it('keeps the focused control and its tab neighbors through reorder and scrolling', () => {
  const view = render(<TaskLane tasks={tasks}>{card}</TaskLane>)
  const button = view.getByText('2')
  act(() => button.focus())
  view.rerender(<TaskLane tasks={[...tasks].reverse()}>{card}</TaskLane>)
  fireEvent.scroll(view.container.firstElementChild!, { target: { scrollTop: 80000 } })
  expect(button).toHaveFocus()
  expect(view.getByText('1')).toBeInTheDocument()
  expect(view.getByText('3')).toBeInTheDocument()
  act(() => button.blur())
  expect(button).not.toBeInTheDocument()
})

it('retains the drag source until dragend and bubbles drops to the column', () => {
  const drop = vi.fn()
  const view = render(<section onDrop={drop}><TaskLane tasks={tasks}>{card}</TaskLane></section>)
  const source = view.getByText('3')
  fireEvent.dragStart(source)
  fireEvent.scroll(view.container.querySelector('section > div')!, { target: { scrollTop: 80000 } })
  expect(source).toBeInTheDocument()
  fireEvent.drop(view.getByText('500'))
  expect(drop).toHaveBeenCalledOnce()
  fireEvent.dragEnd(source)
  expect(source).not.toBeInTheDocument()
})

it.each([true, false])('hydrates a bounded server render with observation = %s', available => {
  const component = <TaskLane tasks={tasks}>{card}</TaskLane>
  const observer = ResizeObserver
  vi.stubGlobal('ResizeObserver', undefined)
  const container = document.createElement('div')
  container.innerHTML = renderToString(component)
  expect(container.querySelectorAll('button').length).toBeLessThan(12)
  const first = container.querySelector('button')
  if (available) vi.stubGlobal('ResizeObserver', observer)
  document.body.appendChild(container)
  render(component, { container, hydrate: true })
  expect(container.querySelector('button')).toBe(first)
  if (!available) expect(container.querySelectorAll('button')).toHaveLength(1000)
})

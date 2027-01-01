import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ChoiceMenu } from './choice-menu'

const choices = [
  { id: 'void', label: 'Void', group: 'Dark' },
  { id: 'blue', label: 'Midnight Blue', group: 'Dark' },
  { id: 'paper', label: 'Paper', group: 'Light' },
]

function Harness() {
  const [value, setValue] = useState('blue')
  return <ChoiceMenu label="Theme" icon={<span>Palette</span>} choices={choices} value={value} onSelect={setValue} />
}

// JSDOM lacks native popover activation. Limit platform shims to this render.
function openMenu() {
  const trigger = screen.getByRole('button', { name: 'Theme' })
  const menu = document.getElementById(trigger.getAttribute('popovertarget') || '')
  if (!menu) throw new Error('Missing popover target')
  let open = true
  menu.style.display = 'block'
  const matches = menu.matches.bind(menu)
  menu.matches = (selector: string) => selector === ':popover-open' ? open : matches(selector)
  menu.hidePopover = () => {
    open = false
    fireEvent(menu, new Event('toggle'))
  }
  menu.querySelectorAll('button').forEach(button => { button.scrollIntoView = vi.fn() })
  fireEvent.click(trigger)
  fireEvent(menu, new Event('toggle'))
  return menu
}

function item(menu: HTMLElement, id: string) {
  const choice = menu.querySelector<HTMLButtonElement>(`[data-choice="${id}"]`)
  if (!choice) throw new Error(`Missing choice ${id}`)
  return choice
}

describe('ChoiceMenu', () => {
  it('opens on the selected item and wraps with arrow keys', async () => {
    render(<Harness />)
    const menu = openMenu()

    await waitFor(() => expect(item(menu, 'blue')).toHaveFocus())
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(item(menu, 'paper')).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(item(menu, 'void')).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'Home' })
    expect(item(menu, 'void')).toHaveFocus()
    fireEvent.keyDown(menu, { key: 'End' })
    expect(item(menu, 'paper')).toHaveFocus()
  })

  it('uses typeahead to focus a matching choice', async () => {
    render(<Harness />)
    const menu = openMenu()
    await waitFor(() => expect(item(menu, 'blue')).toHaveFocus())

    fireEvent.keyDown(menu, { key: 'p' })
    expect(item(menu, 'paper')).toHaveFocus()
  })

  it('returns to the trigger on Tab', async () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Theme' })
    const menu = openMenu()
    await waitFor(() => expect(item(menu, 'blue')).toHaveFocus())
    fireEvent.keyDown(menu, { key: 'Tab' })
    expect(trigger).toHaveFocus()
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  })

  it('selects a choice and returns focus to the trigger', async () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Theme' })
    const menu = openMenu()
    const paper = item(menu, 'paper')
    fireEvent.click(paper)

    expect(paper).toHaveAttribute('aria-checked', 'true')
    expect(trigger).toHaveFocus()
    await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  })
})

it('announces the current value on the closed trigger', () => {
  render(<Harness />)
  expect(screen.getByRole('button', { name: 'Theme' })).toHaveAccessibleDescription('Midnight Blue')
})

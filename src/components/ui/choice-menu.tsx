'use client'

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { composing } from './shell-keyboard'
import { Button } from './button'

interface Choice {
  id: string
  label: string
  swatch?: string
  group?: string
}

export function ChoiceMenu({ label, icon, choices, value, onSelect }: {
  label: string
  icon: ReactNode
  choices: readonly Choice[]
  value?: string
  onSelect: (id: string) => void
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const prefix = useRef({ text: '', time: 0 })

  function focusItem(index: number) {
    const items = menu.current?.querySelectorAll<HTMLButtonElement>('button')
    if (!items?.length) return
    const item = items[(index + items.length) % items.length]
    item.focus({ preventScroll: true })
    item.scrollIntoView({ block: 'nearest' })
  }

  function positionMenu() {
    const popup = menu.current
    if (!popup || !trigger.current) return
    const rect = trigger.current.getBoundingClientRect()
    popup.style.top = `${rect.bottom + 4}px`
    const width = Math.min(parseFloat(getComputedStyle(document.documentElement).fontSize) * 14, window.innerWidth - 16)
    popup.style.right = `${Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 8))}px`
    popup.style.maxHeight = `calc(100dvh - ${rect.bottom + 12}px)`
  }

  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', positionMenu)
    return () => window.removeEventListener('resize', positionMenu)
  }, [open])

  function handleToggle() {
    const visible = !!menu.current?.matches(':popover-open')
    setOpen(visible)
    if (visible) {
      prefix.current.text = ''
      focusItem(Math.max(0, choices.findIndex(item => item.id === value)))
    }
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || composing(event.nativeEvent)) return
    const index = choices.findIndex(item => item.id === document.activeElement?.getAttribute('data-choice'))
    switch (event.key) {
      case 'Escape':
        menu.current?.hidePopover()
        trigger.current?.focus()
        break
      case 'ArrowDown': focusItem(index + 1); break
      case 'ArrowUp': focusItem(index - 1); break
      case 'Home': focusItem(0); break
      case 'End': focusItem(choices.length - 1); break
      case 'Tab':
        trigger.current?.focus()
        menu.current?.hidePopover()
        return
      default: {
        if (event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey) return
        const now = event.timeStamp
        const text = (now - prefix.current.time < 600 ? prefix.current.text : '') + event.key.toLowerCase()
        prefix.current = { text, time: now }
        const match = choices.findIndex(item => item.label.toLowerCase().startsWith(text))
        if (match >= 0) focusItem(match)
      }
    }
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <>
      <Button
        ref={trigger}
        variant="ghost"
        size="icon-sm"
        title={label}
        aria-label={label}
        aria-description={choices.find(choice => choice.id === value)?.label}
        aria-controls={id}
        aria-expanded={open}
        aria-haspopup="menu"
        type="button"
        popoverTarget={id}
        onClick={positionMenu}
      >
        {icon}
      </Button>
      <div
        id={id}
        ref={menu}
        popover="auto"
        role="menu"
        aria-label={label}
        onToggle={handleToggle}
        onKeyDown={handleKey}
        className="fixed inset-auto m-0 w-56 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-md bg-popover py-1 text-popover-foreground shadow-lg outline outline-border"
      >
        {choices.map(({ id, label, swatch, group }, index) => (
          <div key={id} role="none">
            {group && group !== choices[index - 1]?.group && (
              <div aria-hidden className="px-3 py-2 text-xs font-semibold text-muted-foreground">{group}</div>
            )}
            <Button
              role="menuitemradio"
              aria-checked={value === id}
              data-choice={id}
              tabIndex={-1}
              variant="ghost"
              className="h-auto min-h-9 w-full justify-start rounded-none px-3 py-1.5 text-left whitespace-normal text-foreground aria-checked:bg-secondary"
              onClick={() => {
                menu.current?.hidePopover()
                trigger.current?.focus()
                onSelect(id)
              }}
            >
              {swatch && <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: swatch }} />}
              <span className="min-w-0 flex-1 wrap-anywhere">{label}</span>
              {value === id && <span aria-hidden>✓</span>}
            </Button>
          </div>
        ))}
      </div>
    </>
  )
}

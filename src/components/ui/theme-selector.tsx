'use client'

import { useTheme } from 'next-themes'
import { useEffect, useState } from 'react'
import { THEMES } from '@/lib/themes'
import { ChoiceMenu } from './choice-menu'

export function ThemeSelector() {
  const { theme, setTheme } = useTheme()
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    setMounted(true)
  }, [])

  // Migrate legacy "dark" theme to "void"
  useEffect(() => {
    if (mounted && theme === 'dark') {
      setTheme('void')
    }
  }, [mounted, theme, setTheme])

  if (!mounted) return <div className="size-8 rounded-md bg-secondary animate-pulse" />

  return (
    <ChoiceMenu
      label="Change theme"
      icon={<PaletteIcon />}
      choices={THEMES.map(theme => ({ ...theme, group: theme.group === 'dark' ? 'Dark' : 'Light' }))}
      value={theme}
      onSelect={setTheme}
    />
  )
}

function PaletteIcon() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.5" />
      <circle cx="6" cy="5.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="10" cy="5.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="5" cy="8.5" r="1" fill="currentColor" stroke="none" />
      <path d="M10 9.5c0 1.1-.9 2-2 2s-2-.9-2-2" />
    </svg>
  )
}

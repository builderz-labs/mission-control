'use client'

import { useLocale, useTranslations } from 'next-intl'
import { locales, localeNames, type Locale } from '@/i18n/config'
import { ChoiceMenu } from './choice-menu'

function setLocaleCookie(locale: Locale) {
  document.cookie = `NEXT_LOCALE=${locale};path=/;max-age=31536000;SameSite=Lax`
  window.location.reload()
}

/** Popover-style language switcher for the header bar */
export function LanguageSwitcher() {
  const currentLocale = useLocale() as Locale
  const t = useTranslations('common')
  return (
    <ChoiceMenu
      label={t('language')}
      icon={<GlobeIcon />}
      choices={locales.map(id => ({ id, label: localeNames[id] }))}
      value={currentLocale}
      onSelect={id => setLocaleCookie(id as Locale)}
    />
  )
}

/** Native select variant for settings panel and login page */
export function LanguageSwitcherSelect() {
  const currentLocale = useLocale() as Locale

  return (
    <select
      value={currentLocale}
      onChange={(e) => setLocaleCookie(e.target.value as Locale)}
      className="min-h-9 max-w-full px-3 rounded-md bg-secondary text-sm text-foreground cursor-pointer focus:outline-hidden focus:ring-2 focus:ring-primary/50 focus:border-primary transition-smooth"
      aria-label="Language"
    >
      {locales.map((loc) => (
        <option key={loc} value={loc}>
          {localeNames[loc]}
        </option>
      ))}
    </select>
  )
}

function GlobeIcon() {
  return (
    <svg className="w-4 h-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="6.5" />
      <path d="M1.5 8h13" />
      <path d="M8 1.5c1.93 2.13 3 4.47 3 6.5s-1.07 4.37-3 6.5" />
      <path d="M8 1.5c-1.93 2.13-3 4.47-3 6.5s1.07 4.37 3 6.5" />
    </svg>
  )
}

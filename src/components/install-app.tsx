'use client'

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { useTheme } from 'next-themes'
import { isThemeDark } from '@/lib/themes'

interface InstallEvent extends Event {
  prompt(): Promise<unknown>
}

const InstallContext = createContext<{
  visible: boolean
  ios: boolean
  install?: () => void
}>({ visible: false, ios: false })

async function registerWorker(basePath: string) {
  const workers = navigator.serviceWorker
  if (!workers) return
  const scope = new URL(`${basePath}/`, location.origin)
  const script = new URL('mc-sw.js', scope)
  if (scope.origin !== location.origin || !location.pathname.startsWith(scope.pathname)) return

  // Don't replace another app's registration, even during an update.
  const current = await workers.getRegistration(scope.href)
  if (current && (current.scope !== scope.href ||
    [current.active, current.waiting, current.installing].some(worker => worker && worker.scriptURL !== script.href))) return
  await workers.register(script.href, { scope: scope.href, updateViaCache: 'none' })
}

export function InstallProvider({ basePath, children }: { basePath: string; children: ReactNode }) {
  const [visible, setVisible] = useState(false)
  const [ios, setIos] = useState(false)
  const [prompt, setPrompt] = useState<InstallEvent>()
  const { resolvedTheme } = useTheme()

  useEffect(() => {
    if (!resolvedTheme) return
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content',
      isThemeDark(resolvedTheme) ? '#090b10' : '#ffffff')
  }, [resolvedTheme])

  useEffect(() => {
    if (!window.isSecureContext || window.top !== window) return
    // Private browsing or a blocked worker must never prevent normal use.
    void registerWorker(basePath).catch(() => {})
    const standalone = matchMedia('(display-mode: standalone)')
    const apple = navigator as Navigator & { standalone?: boolean }
    setIos(/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))
    const sync = () => setVisible(!standalone.matches && !apple.standalone)
    const capture = (event: Event) => {
      event.preventDefault()
      setPrompt(event as InstallEvent)
    }
    const installed = () => {
      setPrompt(undefined)
      setVisible(false)
    }
    sync()
    standalone.addEventListener('change', sync)
    window.addEventListener('beforeinstallprompt', capture)
    window.addEventListener('appinstalled', installed)
    return () => {
      standalone.removeEventListener('change', sync)
      window.removeEventListener('beforeinstallprompt', capture)
      window.removeEventListener('appinstalled', installed)
    }
  }, [basePath])

  function install() {
    setPrompt(undefined)
    void prompt?.prompt().catch(() => {})
  }

  return (
    <InstallContext.Provider value={{ visible, ios, install: prompt ? install : undefined }}>
      {children}
    </InstallContext.Provider>
  )
}

export function InstallApp() {
  const t = useTranslations('auth')
  const { visible, ios, install } = useContext(InstallContext)
  if (!visible) return null
  const control = 'min-h-11 cursor-pointer py-3 text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2'
  return (
    <div className="text-foreground [overflow-wrap:anywhere]">
      {install ? (
        <button type="button" className={control} onClick={install}>{t('installApp')}</button>
      ) : (
        <details>
          <summary className={control}>{t('installHelp')}</summary>
          <p className="text-sm">
            {ios ? t('installIos') : t('installBrowser')}
          </p>
        </details>
      )}
    </div>
  )
}

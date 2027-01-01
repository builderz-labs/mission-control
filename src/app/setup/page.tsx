'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import Image from 'next/image'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LanguageSwitcherSelect } from '@/components/ui/language-switcher'
import { apiFetch, ApiError } from '@/lib/api-client'
import { navigateWithFullReload } from '@/lib/full-page-navigation'
import { fetchSetupStatusWithRetry } from '@/lib/setup-status'

type SetupStep = 'form' | 'creating'

const SETUP_STATUS_TIMEOUT_MS = 5000
const SETUP_STATUS_ATTEMPTS = 3

export default function SetupPage() {
  const t = useTranslations('auth')
  const tc = useTranslations('common')
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [error, setError] = useState('')
  const [step, setStep] = useState<SetupStep>('form')
  const submitting = useRef(false)
  const unresolved = useRef(false)
  const statusRevision = useRef(0)
  const [checking, setChecking] = useState(true)
  const [setupAvailable, setSetupAvailable] = useState(false)
  const [setupCheckTick, setSetupCheckTick] = useState(0)

  const checkSetupStatus = useCallback(async (retryMessage = '') => {
    const revision = ++statusRevision.current
    setChecking(true)
    setError('')

    try {
      const data = await fetchSetupStatusWithRetry(fetch, {
        attempts: SETUP_STATUS_ATTEMPTS,
        timeoutMs: SETUP_STATUS_TIMEOUT_MS,
      })

      if (revision !== statusRevision.current) return
      if (!data.needsSetup) {
        navigateWithFullReload('/login')
        return
      }

      // A status read may beat a still-running POST. Never offer a second
      // submission while the first outcome remains unknown.
      if (unresolved.current) {
        setSetupAvailable(false)
        setError(t('setupUnconfirmed'))
        setChecking(false)
        return
      }
      submitting.current = false
      setStep('form')
      setError(retryMessage)
      setSetupAvailable(true)
      setChecking(false)
    } catch {
      if (revision !== statusRevision.current) return
      setSetupAvailable(false)
      setError(t('failedToCheckSetup'))
      setChecking(false)
    }
  }, [t])

  useEffect(() => {
    void checkSetupStatus()
    const revision = statusRevision
    return () => { revision.current++ }
  }, [checkSetupStatus, setupCheckTick])

  const handleSubmit = useCallback(async (e: FormEvent) => {
    e.preventDefault()
    if (submitting.current) return
    setError('')

    if (password !== confirmPassword) {
      setError(t('passwordsDoNotMatch'))
      return
    }
    if (password.length < 12) {
      setError(t('passwordTooShort'))
      return
    }

    statusRevision.current++
    const attempt = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('')
    submitting.current = true
    setStep('creating')
    try {
      const res = await apiFetch<Response>('/api/setup', {
        method: 'POST',
        headers: { 'x-setup-attempt': attempt },
        body: JSON.stringify({
          username,
          password,
          displayName: displayName || undefined,
        }),
        redirectOnUnauthenticated: false,
        raw: true,
      })

      if (res.status === 409) {
        await checkSetupStatus(t('setupFailed'))
        return
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        setError(data?.error || t('setupFailed'))
        submitting.current = false
        setStep('form')
        return
      }

      navigateWithFullReload('/')
    } catch (error) {
      // The server may already have created the account. Only retry the
      // read-only status check, never the setup mutation.
      if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500 ||
          error.status === 403) {
        const payload = error instanceof ApiError ? error.payload : null
        const confirmedFailure = error instanceof ApiError && error.status === 500 &&
          payload !== null && typeof payload === 'object' &&
          'failedSetupAttempt' in payload && payload.failedSetupAttempt === attempt
        unresolved.current = !confirmedFailure && !(error instanceof ApiError && error.status === 403)
        await checkSetupStatus(t('setupFailed'))
        return
      }
      submitting.current = false
      setError(t('setupFailed'))
      setStep('form')
    }
  }, [username, password, confirmPassword, displayName, checkSetupStatus, t])

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <div className="w-4 h-4 border-2 border-muted-foreground/30 border-t-muted-foreground rounded-full motion-safe:animate-spin" />
          {t('checkingSetupStatus')}
        </div>
      </div>
    )
  }

  if (!setupAvailable) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4">
        <div className="w-full max-w-sm rounded-lg border border-destructive/20 bg-destructive/10 p-4 text-sm text-destructive space-y-3">
          <p role="alert">{error || t('failedToCheckSetup')}</p>
          <Button
            type="button"
            variant="secondary"
            onClick={() => setSetupCheckTick((v) => v + 1)}
            className="w-full h-auto min-h-11 whitespace-normal py-2 [overflow-wrap:anywhere]"
          >
            {t('checkSetupStatus')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen flex flex-col items-center bg-background p-4">
      <div className="self-end mb-4 max-w-full [&_select]:max-w-full">
        <LanguageSwitcherSelect />
      </div>
      <div className="w-full max-w-sm my-auto [overflow-wrap:anywhere]">
        <div className="flex flex-col items-center mb-8">
          <div className="w-12 h-12 rounded-lg overflow-hidden bg-background border border-border/50 flex items-center justify-center mb-3">
            <Image
              src="/brand/mc-logo-128.png"
              alt="Mission Control logo"
              width={48}
              height={48}
              className="h-full w-full object-cover"
              priority
            />
          </div>
          <h1 className="text-xl font-semibold text-foreground">
            {step === 'form' ? t('welcomeToMC') : t('settingUpMC')}
          </h1>
          <p role="status" className="text-sm text-muted-foreground mt-1">
            {step === 'form'
              ? t('createAdminToStart')
              : t('creatingAdmin')}
          </p>
        </div>

        {step === 'form' && (
          <>
            {error && (
              <div role="alert" className="mb-4 p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-sm text-destructive">
                {error}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="username" className="block text-sm font-medium text-foreground mb-1.5">
                  {t('username')}
                </label>
                <input
                  id="username"
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className="w-full h-11 px-3 rounded-lg bg-secondary border border-border text-foreground text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/50 focus:border-primary transition-smooth"
                  placeholder="admin"
                  autoComplete="username"
                  autoFocus
                  required
                  minLength={2}
                  maxLength={64}
                  pattern="[a-z0-9_.\-]+"
                  title={t('usernameHint')}
                />
              </div>

              <div>
                <label htmlFor="displayName" className="block text-sm font-medium text-foreground mb-1.5">
                  {t('displayName')} <span className="text-muted-foreground font-normal">({tc('optional')})</span>
                </label>
                <input
                  id="displayName"
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="w-full h-11 px-3 rounded-lg bg-secondary border border-border text-foreground text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/50 focus:border-primary transition-smooth"
                  placeholder="Admin"
                  maxLength={100}
                />
              </div>

              <div>
                <label htmlFor="password" className="block text-sm font-medium text-foreground mb-1.5">
                  {t('password')}
                </label>
                <input
                  id="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full h-11 px-3 rounded-lg bg-secondary border border-border text-foreground text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/50 focus:border-primary transition-smooth"
                  placeholder={t('atLeast12Chars')}
                  autoComplete="new-password"
                  required
                  minLength={12}
                />
                {password.length > 0 && password.length < 12 && (
                  <p className="mt-1 text-xs text-amber-400">
                    {t('moreCharsNeeded', { count: 12 - password.length })}
                  </p>
                )}
              </div>

              <div>
                <label htmlFor="confirmPassword" className="block text-sm font-medium text-foreground mb-1.5">
                  {t('confirmPassword')}
                </label>
                <input
                  id="confirmPassword"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full h-11 px-3 rounded-lg bg-secondary border border-border text-foreground text-sm placeholder:text-muted-foreground focus:outline-hidden focus:ring-2 focus:ring-primary/50 focus:border-primary transition-smooth"
                  placeholder={t('repeatPassword')}
                  autoComplete="new-password"
                  required
                  minLength={12}
                />
                {confirmPassword.length > 0 && password !== confirmPassword && (
                  <p className="mt-1 text-xs text-destructive">{t('passwordsDoNotMatch')}</p>
                )}
              </div>

              <Button
                type="submit"
                size="lg"
                className="w-full min-h-11 h-auto py-2 px-3 whitespace-normal rounded-lg"
              >
                {t('createAdminAccount')}
              </Button>
            </form>

            <p className="text-center text-xs text-muted-foreground mt-6">
              {t('firstTimeSetupOnly')}
            </p>
          </>
        )}
      </div>
    </div>
  )
}

'use client'

import { useTranslations } from 'next-intl'
import { useMissionControl } from '@/store'
import { useNavigateToPanel } from '@/lib/navigation'
import { Button } from '@/components/ui/button'

export function LocalModeBanner() {
  const { dashboardMode, bannerDismissed, capabilitiesChecked, dismissBanner } = useMissionControl()
  const navigateToPanel = useNavigateToPanel()
  const t = useTranslations('localModeBanner')
  const tc = useTranslations('common')

  if (!capabilitiesChecked || dashboardMode === 'full' || bannerDismissed) return null

  return (
    <div className="local-mode-banner mx-4 mt-3 mb-0 flex items-center gap-3 px-4 py-2.5 border-b border-border/70 text-sm">
      <span className="w-1.5 h-1.5 rounded-full bg-primary shrink-0" />
      <p className="flex-1 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">{t('noGatewayDetected')}</span>
        {t('runningInLocalMode')}
      </p>
      <Button
        variant="ghost"
        size="xs"
        onClick={() => navigateToPanel('gateways')}
        className="shrink-0 text-2xs font-medium text-foreground underline underline-offset-4"
      >
        {t('configureGateway')}
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={dismissBanner}
        className="shrink-0 text-muted-foreground hover:text-foreground"
        title={tc('dismiss')}
      >
        <svg className="w-3.5 h-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </Button>
    </div>
  )
}

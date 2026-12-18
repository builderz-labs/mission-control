export const SHOW_PROMO_LINKS_SETTING_KEY = 'general.show_promo_links'
export const SETTINGS_CHANGED_EVENT = 'mc:settings-changed'

export function isPromoLinksEnabled(value: string | null | undefined): boolean {
  return value !== 'false'
}

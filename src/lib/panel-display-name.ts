/**
 * Human-readable panel name for messages like "Memory is available in Full
 * mode." Prefers the localized nav label (cost-tracker -> nav.costTracker) and
 * falls back to Title Case of the route id instead of the raw lowercase id.
 */
export function panelDisplayName(tab: string, translate: (key: string) => string | null): string {
  const navKey = tab.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
  const translated = translate(navKey)
  if (translated) return translated
  return tab
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

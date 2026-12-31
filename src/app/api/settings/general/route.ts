import { NextRequest, NextResponse } from 'next/server'
import { requireRole } from '@/lib/auth'
import { denyUnscopedResourceForStrictWorkspace } from '@/lib/workspace-isolation'
import { getDatabase } from '@/lib/db'
import { isPromoLinksEnabled, SHOW_PROMO_LINKS_SETTING_KEY } from '@/lib/general-settings'

/**
 * GET /api/settings/general - Read non-sensitive general settings for any signed-in user.
 * Unlike /api/settings, this endpoint returns an allowlisted, minimal payload.
 */
export async function GET(request: NextRequest) {
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })
  const isolationDenied = denyUnscopedResourceForStrictWorkspace(auth.user, 'host_administration', new URL(request.url).pathname)
  if (isolationDenied) return isolationDenied

  const db = getDatabase()
  const row = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(SHOW_PROMO_LINKS_SETTING_KEY) as { value: string } | undefined

  return NextResponse.json({
    show_promo_links: isPromoLinksEnabled(row?.value),
  })
}

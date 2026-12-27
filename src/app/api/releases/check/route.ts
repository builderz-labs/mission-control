import { NextResponse } from 'next/server'
import { existsSync } from 'node:fs'
import { APP_VERSION } from '@/lib/version'
import { requireRole } from '@/lib/auth'

const GITHUB_RELEASES_URL =
  'https://api.github.com/repos/builderz-labs/mission-control/releases/latest'

/** Simple semver compare: returns 1 if a > b, -1 if a < b, 0 if equal. */
function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map(Number)
  const pb = b.replace(/^v/, '').split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = pa[i] ?? 0
    const nb = pb[i] ?? 0
    if (na > nb) return 1
    if (na < nb) return -1
  }
  return 0
}

// The dashboard calls this on every boot. Without a timeout, a host with no
// (or filtered) egress to api.github.com stalls each call until the OS gives
// up on DNS/TCP (8 s+ for EAI_AGAIN, minutes for a dropped SYN). Bound the
// request and skip GitHub for a while after a failure.
const FETCH_TIMEOUT_MS = 5_000
const FAILURE_BACKOFF_MS = 10 * 60_000
let lastFailureAt = 0

export async function GET(request: Request) {
  // Defense in depth: the proxy requires *some* credential for this route but
  // only checks presence; validate it here so a forged cookie or key-shaped
  // value cannot read version/deployment details.
  const auth = requireRole(request, 'viewer')
  if ('error' in auth) return NextResponse.json({ error: auth.error }, { status: auth.status })

  if (lastFailureAt && Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) {
    return NextResponse.json(
      { updateAvailable: false, currentVersion: APP_VERSION },
      { headers: { 'Cache-Control': 'public, max-age=600' } }
    )
  }

  try {
    const res = await fetch(GITHUB_RELEASES_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      next: { revalidate: 3600 }, // ISR cache for 1 hour
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })

    if (!res.ok) {
      lastFailureAt = Date.now()
      return NextResponse.json(
        { updateAvailable: false, currentVersion: APP_VERSION },
        { headers: { 'Cache-Control': 'public, max-age=3600' } }
      )
    }

    const release = await res.json()
    const latestVersion = (release.tag_name ?? '').replace(/^v/, '')
    const updateAvailable = compareSemver(latestVersion, APP_VERSION) > 0

    const deploymentMode = existsSync('/.dockerenv') ? 'docker' : 'bare-metal'

    return NextResponse.json(
      {
        updateAvailable,
        currentVersion: APP_VERSION,
        latestVersion,
        releaseUrl: release.html_url ?? '',
        releaseNotes: release.body ?? '',
        deploymentMode,
      },
      { headers: { 'Cache-Control': 'public, max-age=3600' } }
    )
  } catch {
    // Network error or timeout — fail gracefully and back off
    lastFailureAt = Date.now()
    return NextResponse.json(
      { updateAvailable: false, currentVersion: APP_VERSION },
      { headers: { 'Cache-Control': 'public, max-age=600' } }
    )
  }
}

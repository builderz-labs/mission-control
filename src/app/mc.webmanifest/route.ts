import type { MetadataRoute } from 'next'
import type { NextRequest } from 'next/server'

export function GET(request: NextRequest) {
  const root = `${request.nextUrl.basePath}/`
  const manifest: MetadataRoute.Manifest = {
    id: root,
    name: 'Mission Control',
    short_name: 'Mission Control',
    start_url: root,
    scope: root,
    display: 'standalone',
    background_color: '#090b10',
    theme_color: '#090b10',
    icons: [
      { src: 'brand/mc-logo-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: 'brand/mc-logo-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: 'brand/mc-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
  return Response.json(manifest, { headers: { 'Content-Type': 'application/manifest+json' } })
}

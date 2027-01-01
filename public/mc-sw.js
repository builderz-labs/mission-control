// The fallback ships with the worker. Browser-managed updates wait for old tabs
// to close. Never claim active editors, reload clients or store server responses.
const offlineV1 = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mission Control unavailable</title>
<style>
  :root { color-scheme: light dark; font: 100%/1.5 system-ui, sans-serif }
  body { margin: 0; padding: 1rem; overflow-wrap: anywhere }
  main { max-width: 32rem; margin: 12vh auto 0 }
  h1 { font-size: 1.5rem }
  a { display: inline-block; padding: .75rem 1rem; background: #1649ab; color: white; border-radius: .5rem }
  a:focus-visible { outline: 3px solid CanvasText; outline-offset: 4px }
</style></head>
<body><main><h1>Mission Control is unreachable</h1>
<p>Check your connection and try again. Your dashboard needs a connection to the server.</p>
<a href="">Try again</a></main></body></html>`

// Restrict the fallback to known panels, including on shared origins.
const panels = new Set([
  '', 'overview', 'missions', 'tasks', 'agents', 'notifications', 'standup', 'sessions',
  'logs', 'cron', 'memory', 'performance', 'cost-tracker', 'tokens', 'agent-costs', 'users',
  'history', 'activity', 'audit', 'webhooks', 'alerts', 'gateways', 'gateway-config',
  'integrations', 'settings', 'super-admin', 'github', 'office', 'monitor', 'skills',
  'channels', 'nodes', 'security', 'debug', 'exec-approvals', 'chat',
])

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.destination !== 'document') return

  const scope = new URL(self.registration.scope)
  const url = new URL(request.url)
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return

  // The dashboard uses single-segment panel links. Leave APIs, auth, health
  // probes, assets, nested paths and non-document requests entirely alone.
  const panel = url.pathname.slice(scope.pathname.length)
  if (!panels.has(panel)) return

  event.respondWith(fetch(request, { cache: 'no-store' }).catch(() =>
    new Response(offlineV1, {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
      },
    })
  ))
})

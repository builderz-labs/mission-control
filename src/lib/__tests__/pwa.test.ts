// @vitest-environment node
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { NextRequest } from 'next/server'
import { describe, expect, it, vi } from 'vitest'
import { GET } from '../../app/mc.webmanifest/route'
import { proxy } from '../../proxy'

const origin = 'http://localhost'
const worker = readFileSync('public/mc-sw.js', 'utf8')

function loadWorker() {
  const handlers: Record<string, (event: unknown) => void> = {}
  const fetch = vi.fn()
  const self = {
    registration: { scope: origin + '/control/' },
    addEventListener(name: string, handler: (event: unknown) => void) { handlers[name] = handler },
  }
  runInNewContext(worker, { self, URL, Response, fetch })
  function navigate(path: string, changes = {}) {
    const respondWith = vi.fn()
    handlers.fetch({
      request: { url: self.registration.scope + path, method: 'GET', mode: 'navigate', destination: 'document', ...changes },
      respondWith,
    })
    return respondWith.mock.calls[0]?.[0] as Promise<Response> | undefined
  }
  return { handlers, fetch, navigate }
}

describe('Mission Control installation', () => {
  it.each(['', '/control'])('uses a stable identity under "%s" and real PNGs', async basePath => {
    const request = new NextRequest(origin + basePath + '/mc.webmanifest', { nextConfig: { basePath } })
    const response = GET(request)
    expect(response.headers.get('content-type')).toBe('application/manifest+json')
    const manifest = await response.json()
    const root = basePath + '/'
    expect(manifest).toMatchObject({ id: root, scope: root, start_url: root, display: 'standalone' })
    expect(manifest.icons.map((icon: { purpose: string }) => icon.purpose)).toEqual(['any', 'any', 'maskable'])
    for (const [index, size] of [192, 512, 512].entries()) {
      const icon = manifest.icons[index]
      expect(icon.sizes).toBe(`${size}x${size}`)
      expect(new URL(icon.src, request.url).pathname).toBe(root + icon.src)
      const png = readFileSync('public/' + icon.src)
      expect(png.toString('ascii', 1, 4)).toBe('PNG')
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size, size])
    }
  })

  it('keeps proxy checks for private documents and APIs', () => {
    const route = (path: string, method = 'GET') => proxy(new NextRequest(origin + path, {
      method, headers: { host: 'localhost' },
    }))
    for (const path of ['/mc-sw.js', '/mc.webmanifest', '/apple-icon.png', '/icon.png']) {
      expect(route(path).status).toBe(200)
      expect(route(path, 'POST').status).toBe(307)
    }
    expect(route('/mc-sw.js/extra').status).toBe(307)
    expect(route('/tasks').headers.get('location')).toBe(origin + '/login')
    expect(route('/api/tasks').status).toBe(401)
  })

  it('leaves other requests and the default update lifecycle alone', () => {
    const { handlers, navigate, fetch } = loadWorker()
    expect(Object.keys(handlers)).toEqual(['fetch'])
    for (const path of ['local-providers', 'api/missions', 'missions/4', 'api/events', 'api/auth/me', 'login', 'setup', 'health', 'other', 'icon.png', '../tasks']) {
      expect(navigate(path)).toBeUndefined()
    }
    for (const change of [{ method: 'POST' }, { mode: 'cors' }, { destination: 'iframe' }, { url: 'https://example.org/control/' }]) {
      expect(navigate('tasks', change)).toBeUndefined()
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(['missions?mission=4', 'performance'])('uses only generic offline content for %s', async path => {
    const { navigate, fetch } = loadWorker()
    fetch.mockRejectedValueOnce(new TypeError('offline'))
    const response = await navigate(path)
    expect(response?.status).toBe(503)
    expect(response?.headers.get('cache-control')).toBe('no-store')
    expect(await response?.text()).not.toContain(path)
  })

  it('never reuses private responses across users, logout, failure or recovery', async () => {
    const { navigate, fetch } = loadWorker()
    const first = new Response('account A')
    const logout = Response.redirect(origin + '/login')
    const denied = new Response(null, { status: 401 })
    const second = new Response('account B')
    for (const response of [first, logout, denied, second]) {
      fetch.mockResolvedValueOnce(response)
      expect(await navigate('tasks')).toBe(response)
    }
    fetch.mockRejectedValueOnce(new TypeError('offline'))
    const offline = await navigate('tasks?private=example')
    expect(offline?.status).toBe(503)
    expect(offline?.headers.get('cache-control')).toBe('no-store')
    const html = await offline?.text()
    expect(html).toContain('Try again')
    expect(html).not.toMatch(/account|private|example|script/i)
    fetch.mockResolvedValueOnce(logout)
    expect(await navigate('')).toBe(logout)
    expect(fetch).toHaveBeenCalledTimes(6)
    for (const [, options] of fetch.mock.calls) expect(options).toEqual({ cache: 'no-store' })
  })
})

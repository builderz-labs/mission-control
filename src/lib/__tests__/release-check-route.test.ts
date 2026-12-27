import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/version', () => ({ APP_VERSION: '2.3.0' }))

const authState = vi.hoisted(() => ({ authenticated: true }))
vi.mock('@/lib/auth', () => ({
  requireRole: () => authState.authenticated
    ? { user: { id: 1, username: 'viewer', role: 'viewer', workspace_id: 1 } }
    : { error: 'Authentication required', status: 401 },
}))

describe('GET /api/releases/check', () => {
  const fetchMock = vi.fn()

  beforeEach(async () => {
    vi.stubGlobal('fetch', fetchMock)
    authState.authenticated = true
    fetchMock.mockReset()
    vi.resetModules() // fresh module state = no failure backoff carried over
  })

  it('rejects callers whose session or API key does not validate', async () => {
    authState.authenticated = false
    const { GET } = await import('@/app/api/releases/check/route')
    const res = await GET(new Request('http://localhost/api/releases/check'))
    expect(res.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('bounds the GitHub request with an abort signal', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ tag_name: 'v2.4.0', html_url: 'u', body: 'n' })))
    const { GET } = await import('@/app/api/releases/check/route')
    const res = await GET(new Request('http://localhost/api/releases/check'))
    expect(await res.json()).toMatchObject({ updateAvailable: true, latestVersion: '2.4.0' })
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })

  it('fails soft and skips GitHub during the backoff window after a failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'))
    const { GET } = await import('@/app/api/releases/check/route')
    const first = await GET(new Request('http://localhost/api/releases/check'))
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ updateAvailable: false, currentVersion: '2.3.0' })
    const second = await GET(new Request('http://localhost/api/releases/check'))
    expect(await second.json()).toEqual({ updateAvailable: false, currentVersion: '2.3.0' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

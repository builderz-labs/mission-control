import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

describe('MC_WEBHOOK_ALLOW_PRIVATE_CIDRS opt-in (#919)', () => {
  it('allows only listed private ranges, never link-local or /0', async () => {
    vi.stubEnv('MC_WEBHOOK_ALLOW_PRIVATE_CIDRS', '10.8.0.0/16, 172.18.0.0/16,fd00:1234::/32,0.0.0.0/0,169.254.0.0/16,garbage')
    const { isBlockedWebhookUrl, isAllowedPrivateDestination } = await import('@/lib/webhooks')
    expect(isBlockedWebhookUrl('http://10.8.3.4:9000/hook')).toBe(false)
    expect(isBlockedWebhookUrl('http://172.18.0.5/hook')).toBe(false)
    expect(isBlockedWebhookUrl('http://[fd00:1234::5]/hook')).toBe(false)
    expect(isBlockedWebhookUrl('http://10.9.0.1/hook')).toBe(true)
    expect(isBlockedWebhookUrl('http://127.0.0.1/hook')).toBe(true)
    expect(isBlockedWebhookUrl('http://169.254.169.254/latest')).toBe(true)
    expect(isBlockedWebhookUrl('http://localhost/hook')).toBe(true)
    expect(isAllowedPrivateDestination('10.8.0.1')).toBe(true)
    vi.unstubAllEnvs()
    expect(isBlockedWebhookUrl('http://10.8.3.4:9000/hook')).toBe(true)
  })
})

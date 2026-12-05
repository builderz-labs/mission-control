import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

describe('webhook SSRF guard: IPv6 forms of private IPv4', () => {
  it.each([
    'http://[::ffff:127.0.0.1]:3498/',
    'http://[::ffff:7f00:1]/',
    'http://[::ffff:a9fe:a9fe]/latest/meta-data/', // 169.254.169.254
    'http://[::ffff:10.0.0.5]/',
    'http://[::127.0.0.1]/',
    'http://[::7f00:1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[64:ff9b::192.168.1.1]/',
    'http://[fec0::1]/',
    'http://[2002:7f00:1::1]/', // 6to4 of 127.0.0.1
    'http://[2002:a9fe:a9fe::]/', // 6to4 of 169.254.169.254
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', // Teredo
    'http://[64:ff9b:1::a00:1]/', // local-use NAT64
    'http://[64:ff9b::a9fe:a9fe]/', // NAT64 of 169.254.169.254
  ])('blocks %s', async (url) => {
    const { isBlockedWebhookUrl } = await import('@/lib/webhooks')
    expect(isBlockedWebhookUrl(url)).toBe(true)
  })

  it.each([
    'https://example.com/hook',
    'http://[2606:4700:4700::1111]/',
    'http://[::ffff:8.8.8.8]/',
    'http://[64:ff9b::808:808]/', // NAT64 of public 8.8.8.8
    'http://[2001:db8::1]/',
  ])('allows public destination %s', async (url) => {
    const { isBlockedWebhookUrl } = await import('@/lib/webhooks')
    expect(isBlockedWebhookUrl(url)).toBe(false)
  })

  it('classifies resolved addresses the same way (delivery-time DNS check)', async () => {
    const { isPrivateAddress } = await import('@/lib/webhooks')
    expect(isPrivateAddress('::ffff:7f00:1')).toBe(true)
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isPrivateAddress('93.184.216.34')).toBe(false)
  })
})

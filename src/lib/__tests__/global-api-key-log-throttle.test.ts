import { describe, expect, it } from 'vitest'
import { shouldLogGlobalApiKeyUse } from '@/lib/auth'

describe('global API key usage logging throttle', () => {
  it('logs the first use per caller, then at most once per 10 minutes', () => {
    const t0 = 1_000_000
    expect(shouldLogGlobalApiKeyUse('agent-a|1.2.3.4', t0)).toBe(true)
    expect(shouldLogGlobalApiKeyUse('agent-a|1.2.3.4', t0 + 1_000)).toBe(false)
    expect(shouldLogGlobalApiKeyUse('agent-a|1.2.3.4', t0 + 9 * 60_000)).toBe(false)
    expect(shouldLogGlobalApiKeyUse('agent-b|1.2.3.4', t0 + 1_000)).toBe(true)
    expect(shouldLogGlobalApiKeyUse('agent-a|1.2.3.4', t0 + 10 * 60_000)).toBe(true)
  })

  it('keeps the tracking map bounded', () => {
    const t0 = 5_000_000
    for (let i = 0; i < 1500; i++) shouldLogGlobalApiKeyUse(`bulk-${i}`, t0)
    // Oldest entries were evicted, so they log again; recent ones stay throttled.
    expect(shouldLogGlobalApiKeyUse('bulk-0', t0 + 1)).toBe(true)
    expect(shouldLogGlobalApiKeyUse('bulk-1499', t0 + 1)).toBe(false)
  })
})

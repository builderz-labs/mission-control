import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

describe('readCappedText', () => {
  it('stops reading an endless body at the limit and cancels the stream', async () => {
    const { readCappedText } = await import('@/lib/webhooks')
    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)))
      },
      cancel() {
        cancelled = true
      },
    })
    const text = await readCappedText(new Response(stream), 4096)
    expect(text).toHaveLength(4096)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })

  it('returns short bodies unchanged', async () => {
    const { readCappedText } = await import('@/lib/webhooks')
    await expect(readCappedText(new Response('ok'), 4096)).resolves.toBe('ok')
  })
})

import { describe, expect, it } from 'vitest'
import { scriptReviewModelId } from '@/lib/agent-runtimes'

describe('installer script review model', () => {
  it('uses the catalog Sonnet dispatch id, not a retired dated id', () => {
    const id = scriptReviewModelId()
    expect(id).toMatch(/^claude-sonnet-/)
    expect(id).not.toBe('claude-sonnet-4-20250514')
  })
})

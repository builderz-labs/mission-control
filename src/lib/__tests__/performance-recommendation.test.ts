import { describe, expect, it } from 'vitest'
import type { PerformanceReport } from '../performance-analytics'
import { agentConstraint, exclusion, recommendProvider } from '../provider-recommendation'

const metrics = {
  success: 5, samples: 5, abandoned: 0, failed: 0, partial: 0, unknown: 0,
  retries: 0, retrySamples: 5, interventions: 0,
  costSamples: 5, meanUsd: 1, medianSeconds: 10, latencySamples: 5,
}
const first = { ...metrics, name: 'openai/gpt-4.1', inputs: ['text' as const], recentSuccess: true }
const second = { ...first, name: 'anthropic/claude-sonnet-4-6', meanUsd: 2 }
const available = [first.name, second.name]
const report: PerformanceReport = {
  start: 1, now: 2, total: 10, completed: 10, ambiguous: 0, attributed: 10,
  metrics, agents: [{ id: 1, name: 'Test', constraint: null }], providers: [first, second],
}

describe('advisory comparison', () => {
  it('requires availability and respects saved settings', () => {
    expect(recommendProvider(report, 1, 'text', [first.name])).toMatch(/Insufficient/)
    for (const config of [{ dispatchModel: 'external' }, { dispatchRuntime: 'direct' },
      { model: { primary: first.name } }, { dispatchEffort: 'high' }, { _dispatchConflict: true }]) {
      const constraint = agentConstraint({ config: JSON.stringify(config), runtime_type: null })
      expect(constraint).toBeTruthy()
      expect(recommendProvider({ ...report, agents: [{ id: 1, name: 'Test', constraint }] }, 1, 'text', available)).toBe(constraint)
    }
    expect(agentConstraint({ config: '{}', runtime_type: 'codex' })).toBeTruthy()
    expect(agentConstraint({ config: 'invalid', runtime_type: null })).toBeTruthy()
    expect(agentConstraint({ config: '{}', runtime_type: null })).toBeNull()
  })

  it('excludes incomplete, stale, unsupported and undersampled candidates', () => {
    for (const patch of [{ unknown: 1 }, { recentSuccess: false }, { samples: 4 },
      { costSamples: 4 }, { latencySamples: 4 }, { name: 'other/model' }, { success: 0 }]) {
      expect(exclusion({ ...first, ...patch }, 'text')).toBeTruthy()
    }
    expect(exclusion({ ...first, inputs: ['image'] }, 'image')).toMatch(/text only/)
  })

  it('uses success before cost, then time, without breaking ties arbitrarily', () => {
    const compare = (patch: Partial<typeof first>) => recommendProvider({
      ...report, providers: [{ ...first, ...patch }, second],
    }, 1, 'text', available)
    expect(compare({ success: 4 })).toContain(second.name + ' for future')
    expect(compare({})).toContain('lower average reported cost')
    expect(compare({ meanUsd: 2, medianSeconds: 9 })).toContain('shorter median')
    expect(compare({ meanUsd: 2 })).toContain('tied')
  })
})

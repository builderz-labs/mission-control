import { describe, expect, it } from 'vitest'
import { panelDisplayName } from '@/lib/panel-display-name'

const nav: Record<string, string> = { memory: 'Memory', costTracker: 'Cost Tracker' }
const t = (key: string) => nav[key] ?? null

describe('panelDisplayName', () => {
  it('uses the localized nav label when one exists', () => {
    expect(panelDisplayName('memory', t)).toBe('Memory')
    expect(panelDisplayName('cost-tracker', t)).toBe('Cost Tracker')
  })

  it('falls back to Title Case instead of the raw route id', () => {
    expect(panelDisplayName('agent-costs', t)).toBe('Agent Costs')
    expect(panelDisplayName('standup', t)).toBe('Standup')
  })
})

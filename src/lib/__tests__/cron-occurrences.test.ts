import { describe, expect, it } from 'vitest'
import { buildDayKey, getCronOccurrences, isCronMatch } from '@/lib/cron-occurrences'

describe('buildDayKey', () => {
  it('formats YYYY-MM-DD in local time', () => {
    const date = new Date(2026, 2, 4, 9, 15, 0, 0)
    expect(buildDayKey(date)).toBe('2026-03-04')
  })
})

describe('getCronOccurrences', () => {
  it('expands daily schedule across range', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime()
    const end = new Date(2026, 2, 5, 0, 0, 0, 0).getTime()
    const rows = getCronOccurrences('0 0 * * *', start, end)
    expect(rows).toHaveLength(4)
    expect(rows.map((r) => r.dayKey)).toEqual([
      '2026-03-01',
      '2026-03-02',
      '2026-03-03',
      '2026-03-04',
    ])
  })

  it('supports step values', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime()
    const end = new Date(2026, 2, 1, 3, 0, 0, 0).getTime()
    const rows = getCronOccurrences('*/30 * * * *', start, end)
    expect(rows).toHaveLength(6)
  })

  it('ignores OpenClaw timezone suffix in display schedule', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime()
    const end = new Date(2026, 2, 2, 0, 0, 0, 0).getTime()
    const rows = getCronOccurrences('0 6 * * * (UTC)', start, end)
    expect(rows).toHaveLength(1)
  })

  it('treats 7 as Sunday in the day-of-week field', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime() // Sunday
    const end = new Date(2026, 2, 15, 0, 0, 0, 0).getTime()
    const days = (schedule: string) => getCronOccurrences(schedule, start, end).map((r) => r.dayKey)
    expect(days('0 9 * * 7')).toEqual(['2026-03-01', '2026-03-08'])
    expect(days('0 9 * * 7')).toEqual(days('0 9 * * 0'))
    expect(days('0 9 * * 6-7')).toEqual(['2026-03-01', '2026-03-07', '2026-03-08', '2026-03-14'])
  })

  it('does not move out-of-range ranges to the nearest valid value', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime()
    const end = new Date(2026, 3, 1, 0, 0, 0, 0).getTime()
    expect(getCronOccurrences('0 25-30 * * *', start, end)).toEqual([])
    expect(getCronOccurrences('0 9 32-40 * *', start, end)).toEqual([])
    expect(getCronOccurrences('0 9 * * 8-9', start, end)).toEqual([])
  })

  it('returns empty list for invalid cron', () => {
    const start = new Date(2026, 2, 1, 0, 0, 0, 0).getTime()
    const end = new Date(2026, 2, 2, 0, 0, 0, 0).getTime()
    expect(getCronOccurrences('invalid', start, end)).toEqual([])
  })
})

describe('isCronMatch', () => {
  it('ignores seconds within the matching minute', () => {
    expect(isCronMatch('0 9 1 * *', new Date(2026, 2, 1, 9, 0, 42, 500))).toBe(true)
    expect(isCronMatch('0 9 1 * *', new Date(2026, 2, 1, 9, 1, 0, 0))).toBe(false)
  })

  it('returns false for invalid cron', () => {
    const date = new Date(2026, 2, 1, 9, 0)
    expect(isCronMatch('invalid', date)).toBe(false)
    expect(isCronMatch('0 9 * *', date)).toBe(false)
    expect(isCronMatch('/5 * * * *', date)).toBe(false)
  })
})

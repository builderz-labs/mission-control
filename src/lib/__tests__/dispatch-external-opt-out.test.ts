import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { EXTERNAL_DISPATCH_OPT_OUT_SQL } from '@/lib/task-dispatch'

describe('scheduler dispatch opt-out for external agents (#921)', () => {
  it('excludes agents with dispatchModel manual/external/none and tolerates bad JSON', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE agents (name TEXT, config TEXT)')
    const rows: Array<[string, string | null]> = [
      ['plain', null],
      ['routed', JSON.stringify({ dispatchModel: 'local/qwen' })],
      ['manual', JSON.stringify({ dispatchModel: 'manual' })],
      ['external', JSON.stringify({ dispatchModel: 'EXTERNAL' })],
      ['none', JSON.stringify({ dispatchModel: 'none' })],
      ['broken', '{not json'],
    ]
    for (const r of rows) db.prepare('INSERT INTO agents VALUES (?, ?)').run(...r)
    const names = db.prepare(`SELECT a.name FROM agents a WHERE ${EXTERNAL_DISPATCH_OPT_OUT_SQL} ORDER BY a.name`).all()
      .map((r: any) => r.name)
    expect(names).toEqual(['broken', 'plain', 'routed'])
  })
})

import assert from 'node:assert/strict'
import { readFileSync, chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readReport } from './reports.ts'

const scope = { workspaceId: 2, actorId: 7, targetId: '12345678' }
const empty = { critical: 0, high: 0, medium: 0 }
const marker = 'synthetic-private-data'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-reports-'))
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = check => join(dir, `2-7-12345678-${check}.json`)
  function publish(check, result, overrides = {}) {
    writeFileSync(file(check), JSON.stringify({
      version: 1, ...scope, check, complete: true, checkedAt: Date.now(), result, ...overrides,
    }), { mode: 0o600 })
  }
  return { dir, file, publish, read: (check, allowed = () => true) => readReport(dir, scope, check, allowed) }
}

export function registerCases(test) {
  test('projects all six sources without exposing scanner data', t => {
    const { read, publish } = fixture(t)
    for (const [check, result, expected] of [
      ['repository', { ...empty, verdict: 'ADOPT' }, 'No flags reported'],
      ['dependencies', { ...empty, high: 1, verdict: 'REJECT' }, 'Blocked'],
      ['secrets', 'CRITICAL 0 · MAJOR 2', 'Review required'],
      ['content', 'CRITICAL 0 · HIGH 0 · MEDIUM 1', 'Review required'],
      ['url', { verdict: 'REVIEW', reasons: marker }, 'Review required'],
      ['presign', { verdict: 'BLOCK', reasons: [{ verdict: 'BLOCK', detail: marker }] }, 'Blocked'],
    ]) {
      publish(check, typeof result === 'string' ? result : { ...result, raw: marker })
      const report = read(check)
      assert.equal(report.verdict, expected)
      assert.equal(JSON.stringify(report).includes(marker), false)
    }
  })

  test('retains only fixed finding labels, rule IDs and coverage', t => {
    const { read, publish } = fixture(t)
    for (const [check, result, code, label] of [
      ['repository', { ...empty, high: 1, verdict: 'REJECT' }, 'HOOK', 'Repository hook'],
      ['dependencies', { ...empty, high: 1, verdict: 'REJECT' }, 'LIFECYCLE', 'Install script'],
      ['secrets', 'CRITICAL 1 · MAJOR 0', 'SECRET', 'Secret marker'],
      ['content', 'CRITICAL 0 · HIGH 1 · MEDIUM 0', 'INJECT', 'Instruction override'],
    ]) {
      publish(check, result, { categories: [code, marker] })
      assert.ok(read(check).details.endsWith(label + ' · Other finding'))
    }
    publish('url', { verdict: 'BLOCK', reasons: 'credentials_in_url,blocked_extension:' + marker })
    assert.equal(read('url').details, 'Embedded credentials · Blocked file type')
    publish('presign', {
      verdict: 'REVIEW', simulation: 'not_run', not_checked: ['inner instructions not seen', marker],
      reasons: [{ verdict: 'REVIEW', id: 'P4' }, { verdict: 'REVIEW', id: marker }],
    })
    assert.equal(read('presign').details,
      'Simulation not run · Rule P4 · Other transaction finding · Inner instructions unseen · Other coverage limits')
  })

  test('authorization is checked again on every read and fails closed', t => {
    const { read, publish } = fixture(t)
    publish('content', 'CRITICAL 0 · HIGH 0 · MEDIUM 0')
    assert.equal(readReport(undefined, scope, 'content', () => true), null)
    assert.ok(read('content'))
    assert.equal(read('content', () => false), null)
    assert.equal(read('content', () => { throw Error(marker) }), null)
    assert.equal(read('content', () => Promise.resolve(false)), null)
  })

  test('does not present absent, stale, partial or inconsistent evidence as clean', t => {
    const { read, publish, file } = fixture(t)
    assert.equal(read('content'), null)
    for (const override of [
      { workspaceId: 1 }, { actorId: 8 }, { targetId: '87654321' }, { version: 2 }, { check: 'repository' },
      { complete: false }, { checkedAt: 1 }, { checkedAt: Date.now() + 60000 },
      { result: {} }, { result: { ...empty, medium: -1 } },
    ]) {
      publish('content', 'CRITICAL 0 · HIGH 0 · MEDIUM 0', override)
      assert.equal(read('content'), null)
    }
    publish('repository', { ...empty, critical: 1, verdict: 'ADOPT' })
    assert.equal(read('repository'), null)
    publish('presign', { verdict: 'ALLOW', reasons: [{ verdict: 'BLOCK' }] })
    assert.equal(read('presign'), null)
    publish('url', { verdict: 'ALLOW', reasons: 'ip,allowlisted_host' })
    assert.equal(read('url').verdict, 'Review required')
    publish('url', { verdict: 'ALLOW' })
    assert.equal(read('url'), null)
    writeFileSync(file('content'), '{')
    assert.equal(read('content'), null)
    publish('content', 'CRITICAL 0 · HIGH 0 · MEDIUM 0', { padding: marker.repeat(1024) })
    assert.equal(read('content'), null)
  })

  test('refuses symlinks and public files or directories', t => {
    const { dir, read, publish, file } = fixture(t)
    publish('content', 'CRITICAL 0 · HIGH 0 · MEDIUM 0')
    chmodSync(file('content'), 0o644)
    assert.equal(read('content'), null)
    chmodSync(file('content'), 0o600)
    chmodSync(dir, 0o755)
    assert.equal(read('content'), null)
    chmodSync(dir, 0o700)
    const target = file('content')
    const link = join(dir, 'link')
    writeFileSync(link, readFileSync(target), { mode: 0o600 })
    rmSync(target)
    symlinkSync(link, target)
    assert.equal(read('content'), null)
  })
}

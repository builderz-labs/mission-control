import assert from 'node:assert/strict'
import test from 'node:test'
import { summarize } from './summarize-receipt.mjs'

function fixture() {
  return {
    schema: 'crust/solana-developer-practice/v1', local_only: true,
    validator_replacement: false, deployment: false, broadcast: false, live_pq: false,
    custody: false, kernel_proof_run: false,
    policy_cases: [{ lane: 'token', case: 'cap boundary', accepted: true }],
    ctc1_lifecycle: {
      schema: 'crust/ctc1-lifecycle-replay/v1', runtime: 'LiteSVM/Solders 0.29.0',
      local_only: true, network_writes: false, executable_refinement_proved: false,
      elf_bytes: 3312, elf_sha256: 'a'.repeat(64),
      cases: [{ case: 'mint', accepted: true }, { case: 'over cap', accepted: false }],
    },
  }
}
const encode = v => Buffer.from(JSON.stringify(v))

test('summarizes but does not endorse a reported receipt', () => {
  const { content } = summarize(encode(fixture()))
  assert.match(content, /not independently verified/)
  assert.match(content, /2 cases \(1 accepted, 1 rejected\)/)
  assert.match(content, /Receipt SHA-256: [a-f0-9]{64}/)
})

test('rejects a claimed deployment or proof', () => {
  for (const key of ['deployment', 'broadcast', 'live_pq', 'kernel_proof_run']) {
    assert.throws(() => summarize(encode({ ...fixture(), [key]: true })), /claims/)
  }
})

test('rejects wrong schema or oversized file', () => {
  assert.throws(() => summarize(encode({ ...fixture(), schema: 'unknown' })), /schema/)
  assert.throws(() => summarize(Buffer.alloc(65_537)), /size/)
})

test('rejects duplicate and malformed case fields', () => {
  const r = fixture()
  r.ctc1_lifecycle.cases.push(r.ctc1_lifecycle.cases[0])
  assert.throws(() => summarize(encode(r)), /Duplicate/)
  r.ctc1_lifecycle.cases.pop()
  r.policy_cases[0].accepted = 'true'
  assert.throws(() => summarize(encode(r)), /case row/)
})

test('does not echo receipt-supplied text or URLs into a task comment', () => {
  const r = fixture()
  r.secret = 'must-not-appear'
  r.url = 'https://example.test/should-not-appear'
  assert.doesNotMatch(summarize(encode(r)).content, /must-not-appear|example.test/)
})

// Standalone integration example. No Crust code is bundled or executed.
import { open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const SCHEMA = 'crust/solana-developer-practice/v1'
const MAX_BYTES = 65_536
const HASH = /^[a-f0-9]{64}$/
const text = /^[a-z0-9][a-z0-9 ._-]{0,79}$/i

function requireValue(condition, message) {
  if (!condition) throw new Error(message)
}

function count(rows, max, identify) {
  requireValue(Array.isArray(rows) && rows.length > 0 && rows.length <= max, 'Invalid case list')
  const seen = new Set()
  let accepted = 0
  for (const row of rows) {
    requireValue(row && typeof row.case === 'string' && text.test(row.case) &&
      typeof row.accepted === 'boolean', 'Invalid case row')
    const label = identify(row)
    requireValue(!seen.has(label), 'Duplicate case')
    seen.add(label)
    if (row.accepted) accepted++
  }
  return { total: rows.length, accepted, rejected: rows.length - accepted }
}

export function summarize(raw) {
  requireValue(Buffer.isBuffer(raw) && raw.length > 0 && raw.length <= MAX_BYTES, 'Receipt size out of bounds')
  const r = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw))
  requireValue(r && r.schema === SCHEMA, 'Unsupported receipt schema')
  requireValue(r.local_only === true && ['validator_replacement', 'deployment',
    'broadcast', 'live_pq', 'custody', 'kernel_proof_run'].every(key => r[key] === false),
  'Unexpected deployment, proof or custody claims')
  const token = r.ctc1_lifecycle
  requireValue(token?.schema === 'crust/ctc1-lifecycle-replay/v1' &&
    token.runtime === 'LiteSVM/Solders 0.29.0' && token.local_only === true &&
    token.network_writes === false && token.executable_refinement_proved === false &&
    typeof token.elf_sha256 === 'string' && HASH.test(token.elf_sha256) &&
    Number.isSafeInteger(token.elf_bytes) && token.elf_bytes > 0 && token.elf_bytes <= 1_048_576,
  'Invalid local token replay summary')
  const lifecycle = count(token.cases, 128, row => row.case)
  const policy = count(r.policy_cases, 256, row => {
    requireValue(typeof row.lane === 'string' && text.test(row.lane), 'Invalid policy lane')
    return row.lane + ':' + row.case
  })
  const digest = createHash('sha256').update(raw).digest('hex')
  return {
    content: [
      'Crust · Offline replay receipt (reported, not independently verified)',
      `Token lifecycle: ${lifecycle.total} cases (${lifecycle.accepted} accepted, ${lifecycle.rejected} rejected).`,
      `Policy fixtures: ${policy.total} cases (${policy.accepted} accepted, ${policy.rejected} rejected).`,
      `Local SVM ELF: ${token.elf_bytes} bytes; SHA-256 ${token.elf_sha256}.`,
      `Receipt SHA-256: ${digest}.`,
      'No proof or deployment is attested by this importer. Review and reproduce independently before relying on the report.',
    ].join('\n'),
  }
}

async function main() {
  requireValue(process.argv.length === 3, 'Usage: node summarize-receipt.mjs RECEIPT.json')
  const f = await open(process.argv[2], 'r')
  try {
    const stat = await f.stat()
    requireValue(stat.isFile() && stat.size <= MAX_BYTES, 'Expected a bounded regular file')
    const bytes = Buffer.alloc(MAX_BYTES + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await f.read(bytes, length, bytes.length - length, null)
      if (!bytesRead) break
      length += bytesRead
    }
    console.log(JSON.stringify(summarize(bytes.subarray(0, length))))
  } finally {
    await f.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Crust receipt not imported. Check the path, size, schema and scope.')
    process.exitCode = 2
  })
}

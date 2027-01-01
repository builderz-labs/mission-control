import { constants, lstatSync, openSync, fstatSync, readSync, closeSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const checks = {
  repository: 'Repository',
  dependencies: 'Dependency changes',
  secrets: 'Secrets and code execution',
  url: 'URL',
  content: 'External text',
  presign: 'Pre-sign review',
} as const

type Check = keyof typeof checks
type Scope = { workspaceId: number; actorId: number; targetId: string }
type Verdict = 'No flags reported' | 'Review required' | 'Blocked'
type Summary = { verdict: Verdict; details?: string }
type Report = Summary & { checkedAt: number }

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

const adoption = new Map([
  ['LIFECYCLE', 'Install script'], ['HOOK', 'Repository hook'], ['WORKFLOW', 'Workflow finding'],
  ['CONFIG', 'Configuration finding'], ['WALLET', 'Wallet access'], ['MCP', 'MCP configuration'],
])
const categories = {
  repository: adoption,
  dependencies: adoption,
  secrets: new Map([
    ['SECRET', 'Secret marker'], ['DROPPER', 'Dropper pattern'], ['WORM', 'Worm pattern'],
    ['INVISIBLE_UNICODE', 'Invisible characters'], ['PATH', 'Local path'], ['INFRA', 'Infrastructure marker'],
    ['PERSONAL', 'Personal information'], ['MARKER', 'Private marker'],
  ]),
  content: new Map([
    ['EXFIL', 'Data extraction request'], ['INJECT', 'Instruction override'], ['CREDS', 'Credential request'],
    ['COVERT', 'Concealed action'], ['HIDDEN_UNICODE', 'Hidden characters'], ['SOCIAL', 'Social engineering'],
    ['MCP_POISON', 'Tool description finding'], ['WALLET_COERCE', 'Signing pressure'],
  ]),
}

const urlLabels = new Map([
  ['insecure_http', 'Insecure HTTP'], ['credentials_in_url', 'Embedded credentials'],
  ['local_host', 'Local host'], ['ip_literal_host', 'IP address'], ['punycode_host', 'Encoded hostname'],
  ['url_shortener', 'Shortened URL'], ['file_host', 'File host'], ['blocked_scheme', 'Blocked scheme'],
  ['blocked_extension', 'Blocked file type'], ['review_extension', 'File type needs review'],
  ['download_path_hint', 'Possible download'], ['allowlisted_host', 'Host allowlist exception'],
])

const limits = new Map([
  ['lookup tables not resolved', 'Unresolved lookup tables'],
  ['inner instructions not seen', 'Inner instructions unseen'],
  ['programs, authorities, and outflows were not evaluated', 'Programs, authorities and outflows unchecked'],
  ['token mint not identified; per-mint caps were not applied', 'Mint limits unchecked'],
  ['durable-nonce lifetime is not analyzed', 'Nonce lifetime unchecked'],
  ['static sol outflow is a lower bound and does not include the fee', 'Fees excluded from static outflow'],
])

function coverage(result: Record<string, unknown>, reasons: unknown[]): string {
  const simulation = result.simulation === 'ok' ? 'Simulation reported'
    : result.simulation === 'not_run' ? 'Simulation not run' : 'Simulation unavailable'
  const labels = new Set([simulation])
  for (const reason of reasons) {
    const id = object(reason) && reason.id
    labels.add(typeof id === 'string' && /^(P([1-9]|1[0-5])|ALT|SIGNER)$/.test(id)
      ? `Rule ${id}` : 'Other transaction finding')
  }
  if (Array.isArray(result.not_checked) && result.not_checked.length) {
    for (const note of result.not_checked) labels.add(limits.get(note) ?? 'Other coverage limits')
  } else {
    labels.add('Coverage details unavailable')
  }
  return [...labels].join(' · ')
}

// Project only bounded counts and fixed labels. Never forward scanner text or errors.
function summarize(check: Check, input: unknown): Summary | null {
  let result = input
  if (check === 'secrets' || check === 'content') {
    if (typeof input !== 'string') return null
    const match = check === 'secrets'
      ? /^CRITICAL (\d+) · MAJOR (\d+)$/.exec(input)
      : /^CRITICAL (\d+) · HIGH (\d+) · MEDIUM (\d+)$/.exec(input)
    if (!match) return null
    result = check === 'secrets'
      ? { critical: Number(match[1]), major: Number(match[2]) }
      : { critical: Number(match[1]), high: Number(match[2]), medium: Number(match[3]) }
  }
  if (!object(result)) return null
  const { critical, high, medium, major, verdict, reasons } = result
  if (check === 'url' || check === 'presign') {
    let details: string
    if (check === 'url') {
      if (typeof reasons !== 'string' || !reasons.trim()) return null
      if (verdict === 'ALLOW' && reasons.split(',').includes('allowlisted_host')) {
        return { verdict: 'Review required', details: 'Host allowlist exception' }
      }
      if ((verdict === 'ALLOW') !== (reasons === 'ok')) return null
      details = reasons === 'ok' ? 'URL structure only' : [...new Set(reasons.split(',').map(
        reason => urlLabels.get(reason.split(':')[0]) ?? 'Other URL finding',
      ))].join(' · ')
    } else {
      if (!Array.isArray(reasons) || !reasons.every(r => object(r) && (r.verdict === 'BLOCK' || r.verdict === 'REVIEW'))) return null
      const expected = reasons.some(r => r.verdict === 'BLOCK') ? 'BLOCK' : reasons.length ? 'REVIEW' : 'ALLOW'
      if (verdict !== expected) return null
      details = coverage(result, reasons)
    }
    if (verdict === 'BLOCK') return { verdict: 'Blocked', details }
    if (verdict === 'REVIEW') return { verdict: 'Review required', details }
    return verdict === 'ALLOW' ? { verdict: 'No flags reported', details } : null
  }
  if (!count(critical)) return null
  if (check === 'secrets') {
    if (!count(major)) return null
    return {
      verdict: critical ? 'Blocked' : major ? 'Review required' : 'No flags reported',
      details: `${critical} critical · ${major} major`,
    }
  }
  if (!count(high) || !count(medium)) return null
  const hard = critical > 0 || high > 0
  if (check !== 'content') {
    const expected = hard ? 'REJECT' : medium ? 'REVIEW' : 'ADOPT'
    // vet-incoming can also request engine review with zero severity counts.
    if (verdict !== expected && !(expected === 'ADOPT' && verdict === 'REVIEW')) return null
  }
  return {
    verdict: hard ? 'Blocked' : medium || verdict === 'REVIEW' ? 'Review required' : 'No flags reported',
    details: `${critical} critical · ${high} high · ${medium} medium`,
  }
}

const limit = 16 * 1024

// The operator owns the directory and its ancestors. Bind checks to the open
// descriptor and cap the read even if the producer replaces the snapshot.
function snapshot(directory: string, name: string): unknown {
  const uid = process.getuid?.()
  const dir = lstatSync(join(directory, '.').replace(/\/+$/, ''))
  if (uid === undefined || !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077)) return null
  const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077) || file.size > limit) return null
    const bytes = Buffer.alloc(limit + 1)
    if (readSync(fd, bytes) !== file.size) return null
    return JSON.parse(bytes.toString('utf8', 0, file.size))
  } finally {
    closeSync(fd)
  }
}

export function readReport(
  directory: string | undefined, scope: Scope, check: Check, permitted: () => boolean,
): Report | null {
  const { workspaceId, actorId, targetId } = scope
  if (!/^[0-9]{8}$/.test(targetId) || !directory || !isAbsolute(directory) || !Object.hasOwn(checks, check)
    || !count(workspaceId) || !workspaceId || !count(actorId) || !actorId) return null
  try {
    if (permitted() !== true) return null
    const data = snapshot(directory, `${workspaceId}-${actorId}-${targetId}-${check}.json`)
    if (!object(data) || data.version !== 1 || data.complete !== true || data.check !== check
      || data.workspaceId !== workspaceId || data.actorId !== actorId || data.targetId !== targetId
      || !count(data.checkedAt)) return null
    const age = Date.now() - data.checkedAt
    if (age < 0 || age > 15 * 60_000) return null
    const summary = summarize(check, data.result)
    if (!summary) return null
    if (check !== 'url' && check !== 'presign' && data.categories !== undefined) {
      if (!Array.isArray(data.categories) || data.categories.length > 32) return null
      if (data.categories.length && summary.verdict === 'No flags reported') return null
      const labels = new Set(data.categories.map(code => categories[check].get(code) ?? 'Other finding'))
      if (labels.size) summary.details += ' · ' + [...labels].join(' · ')
    }
    return { ...summary, checkedAt: data.checkedAt }
  } catch {
    return null
  }
}

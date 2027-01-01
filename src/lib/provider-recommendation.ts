import type { PerformanceReport } from './performance-analytics'
import type { ModelInputModality } from './models'

export function agentConstraint(agent: { runtime_type: string | null; config: string | null }) {
  try {
    const config = JSON.parse(agent.config ?? '{}')
    if (!config || Array.isArray(config) || typeof config !== 'object' || config._dispatchConflict) {
      return 'Review the agent configuration first.'
    }
    if (config.dispatchModel || config.model || config.dispatchEffort || config.provider ||
        (config.dispatchRuntime && config.dispatchRuntime !== 'auto') ||
        (agent.runtime_type && !['auto', 'custom'].includes(agent.runtime_type))) {
      return 'Keep the existing model, provider or runtime selection. No alternative suggested.'
    }
    return null
  } catch {
    return 'Review the agent configuration first.'
  }
}

type Candidate = PerformanceReport['providers'][number]

export function exclusion(row: Candidate, input: ModelInputModality) {
  if (!['anthropic', 'openai', 'minimax', 'ollama'].includes(row.name.split('/')[0])) return 'No direct adapter'
  if (input !== 'text') return 'Direct tasks support text only'
  if (!row.inputs.includes(input)) return 'Input support unknown'
  if (!row.recentSuccess) return 'No recent success on latest run'
  if (row.samples < 5) return 'Fewer than 5 tasks'
  if (row.unknown || row.costSamples !== row.samples || row.latencySamples !== row.samples) return 'Incomplete records'
  if (!row.success) return 'No successful tasks'
  return null
}

// Lexicographic ordering keeps every tie-break inspectable. Do not rank
// incomplete data as free or instant, or resolve an exact tie by array order.
function compare(a: Candidate, b: Candidate) {
  return b.success / b.samples - a.success / a.samples ||
    a.meanUsd! - b.meanUsd! || a.medianSeconds! - b.medianSeconds!
}

export function recommendProvider(report: PerformanceReport, agentId: number, input: ModelInputModality, available: readonly string[]) {
  const agent = report.agents.find(item => item.id === agentId)
  if (!agent) return 'Choose an agent to check its saved preferences.'
  if (agent.constraint) return agent.constraint
  const candidates = report.providers.filter(row => available.includes(row.name) && !exclusion(row, input)).sort(compare)
  const [best, next] = candidates
  if (!best || !next) return 'Insufficient evidence to compare two eligible models with confirmed availability.'
  if (compare(best, next) === 0) return 'The leading models are tied. No preference.'
  const reason = best.success / best.samples > next.success / next.samples ? 'higher success rate'
    : best.meanUsd !== next.meanUsd ? 'lower average reported cost at the same success rate'
    : 'shorter median time at the same success rate and reported cost'
  return `Consider ${best.name} for future ${input} input. It had a ${reason} than ${next.name}.`
}

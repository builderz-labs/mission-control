import { describe, expect, it } from 'vitest'
import { calculateTokenCost, getModelPricing } from '@/lib/token-pricing'
import { getProviderFromModel } from '@/lib/provider-subscriptions'

describe('token pricing', () => {
  it('uses separate input/output rates for Claude Sonnet 4.5', () => {
    const cost = calculateTokenCost('anthropic/claude-sonnet-4-5', 10, 185)
    expect(cost).toBeCloseTo(0.002805, 9)
  })

  it('matches model aliases by short model name', () => {
    const pricing = getModelPricing('gateway::claude-opus-4-6')
    expect(pricing.inputPerMTok).toBe(5.0)
    expect(pricing.outputPerMTok).toBe(25.0)
  })

  it('uses current Anthropic pricing for Opus 4.5/4.6 and Haiku 4.5 (verified 2026-05)', () => {
    // Opus 4.5/4.6 are $5/$25 per MTok (not the old $15/$75 4.1-era pricing).
    expect(getModelPricing('claude-opus-4-5')).toMatchObject({ inputPerMTok: 5.0, outputPerMTok: 25.0 })
    expect(getModelPricing('claude-opus-4-6')).toMatchObject({ inputPerMTok: 5.0, outputPerMTok: 25.0 })
    // Haiku 4.5 is $1/$5 (Haiku 3.5 retired stays $0.80/$4).
    expect(getModelPricing('claude-haiku-4-5')).toMatchObject({ inputPerMTok: 1.0, outputPerMTok: 5.0 })
    expect(getModelPricing('claude-3-5-haiku')).toMatchObject({ inputPerMTok: 0.8, outputPerMTok: 4.0 })
    // Sonnet 4.6 unchanged at $3/$15.
    expect(getModelPricing('claude-sonnet-4-6')).toMatchObject({ inputPerMTok: 3.0, outputPerMTok: 15.0 })
  })

  it('falls back to conservative default pricing for unknown models', () => {
    const cost = calculateTokenCost('unknown/model', 1_000_000, 1_000_000)
    expect(cost).toBe(18)
  })

  it('treats every Ollama-served model as free, not only the catalog ones', () => {
    // Ollama runs on the user's own hardware, so an uncatalogued local model must not
    // fall through to the $3/$15 default and show a cloud-sized bill.
    expect(getModelPricing('ollama/qwen3:4b-instruct-2507-q4_K_M')).toMatchObject({ inputPerMTok: 0, outputPerMTok: 0 })
    expect(calculateTokenCost('ollama/llama3.2:3b', 1_000_000, 1_000_000)).toBe(0)
    expect(calculateTokenCost('Ollama/Gemma4:E4B', 500_000, 500_000)).toBe(0)
  })

  it('uses current Groq pricing for Llama 8B and 70B (verified 2026-06)', () => {
    expect(getModelPricing('groq/llama-3.1-8b-instant')).toMatchObject({ inputPerMTok: 0.05, outputPerMTok: 0.08 })
    expect(getModelPricing('groq/llama-3.3-70b-versatile')).toMatchObject({ inputPerMTok: 0.59, outputPerMTok: 0.79 })
  })

  it('uses current Moonshot and MiniMax pricing (verified 2026-07)', () => {
    // Kimi K2.5 is $0.60/$3.00 and MiniMax M2.1 is $0.30/$1.20 per MTok —
    // the old single "blended" rates undercounted output cost.
    expect(getModelPricing('moonshot/kimi-k2.5')).toMatchObject({ inputPerMTok: 0.6, outputPerMTok: 3.0 })
    expect(getModelPricing('minimax/minimax-m2.1')).toMatchObject({ inputPerMTok: 0.3, outputPerMTok: 1.2 })
  })

  it.each(['MiniMax-M3.1-Flash', 'minimax/MiniMax-M3.1-Flash'])('prices Flash before the M3 substring for %s', (model) => {
    expect(getModelPricing(model)).toEqual({
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheReadPerMTok: 0.015,
      cacheWritePerMTok: null,
    })
    expect(calculateTokenCost(model, 1_000_000, 1_000_000)).toBe(0.75)
    expect(getProviderFromModel(model)).toBe('minimax')
  })

  it('uses current MiniMax pricing, including cache rates', () => {
    expect(getModelPricing('minimax/MiniMax-M3')).toMatchObject({
      inputPerMTok: 0.6,
      outputPerMTok: 2.4,
      cacheReadPerMTok: 0.12,
      cacheWritePerMTok: null,
    })
    expect(getModelPricing('minimax/MiniMax-M2.7')).toMatchObject({
      inputPerMTok: 0.3,
      outputPerMTok: 1.2,
      cacheReadPerMTok: 0.06,
      cacheWritePerMTok: 0.375,
    })
  })

  it('maps bare MiniMax model IDs to the provider', () => {
    expect(getProviderFromModel('MiniMax-M3')).toBe('minimax')
    expect(getProviderFromModel('MiniMax-M2.7')).toBe('minimax')
  })

  it('keeps local models at zero cost', () => {
    const cost = calculateTokenCost('ollama/qwen2.5-coder:14b', 50_000, 50_000)
    expect(cost).toBe(0)
  })

  it('returns zero cost for subscribed providers', () => {
    const cost = calculateTokenCost('anthropic/claude-sonnet-4-5', 2000, 2000, {
      providerSubscriptions: { anthropic: true },
    })
    expect(cost).toBe(0)
  })

  it('maps providers from model prefixes and names', () => {
    expect(getProviderFromModel('openai/gpt-4.1')).toBe('openai')
    expect(getProviderFromModel('anthropic/claude-sonnet-4-5')).toBe('anthropic')
    expect(getProviderFromModel('venice/llama-3.3-70b')).toBe('venice')
    expect(getProviderFromModel('gateway::codex-mini')).toBe('openai')
  })
})

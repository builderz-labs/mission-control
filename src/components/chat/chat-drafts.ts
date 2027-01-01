import { useSyncExternalStore } from 'react'
import type { ChatAttachment } from '@/store'

type Attempt = { key: string; nonce: string }
export type Reference = {
  id: string
  projectId: number
  version: number
  title: string
  source: string | null
  context: string
}
type Draft = {
  reference?: Reference
  text: string
  recipient?: string
  attachments: ChatAttachment[]
  nonce?: string
}
const empty: Draft = { text: '', attachments: [] }

// Owned by a single authenticated panel scope. Keep message bodies and files
// out of browser storage. Never persist an opt-in to external forwarding.
export class DraftBook {
  // The thread can accept one unresolved send across all project-specific drafts.
  private attempts = new Map<number, Attempt>()
  private entries = new Map<string, Draft>()
  private listeners = new Set<() => void>()
  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => {
      this.listeners.delete(notify)
    }
  }
  attempt = (thread: number) => this.attempts.get(thread)
  begin(thread: number, key: string, nonce: string) {
    if (this.attempts.has(thread)) return false
    this.attempts.set(thread, { key, nonce })
    this.update(key, { nonce })
    return true
  }
  finish(thread: number, nonce: string, accepted: boolean) {
    const attempt = this.attempt(thread)
    if (!attempt || attempt.nonce !== nonce) return
    this.attempts.delete(thread)
    if (accepted) this.resolve(attempt.key, nonce)
    else this.update(attempt.key, { nonce: undefined })
  }
  get = (key: string) => this.entries.get(key) ?? empty
  update(key: string, patch: Partial<Draft>) {
    this.entries.set(key, { ...this.get(key), ...patch })
    this.listeners.forEach((fn) => fn())
  }
  resolve(key: string, nonce: string) {
    if (this.get(key).nonce !== nonce) return
    this.entries.delete(key)
    this.listeners.forEach((fn) => fn())
  }
}

export function useDraft(book: DraftBook, key: string) {
  return useSyncExternalStore(
    book.subscribe,
    () => book.get(key),
    () => empty,
  )
}

export function useThreadAttempt(book: DraftBook, thread: number) {
  return useSyncExternalStore(
    book.subscribe,
    () => book.attempt(thread),
    () => undefined,
  )
}

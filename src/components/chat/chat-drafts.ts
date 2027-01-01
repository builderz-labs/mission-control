import { useSyncExternalStore } from 'react'
import type { ChatAttachment } from '@/store'

type Draft = { text: string; recipient?: string; attachments: ChatAttachment[]; nonce?: string }
const empty: Draft = { text: '', attachments: [] }

// Owned by a single authenticated panel scope. Keep message bodies and files
// out of browser storage. Never persist an opt-in to external forwarding.
export class DraftBook {
  private entries = new Map<string, Draft>()
  private listeners = new Set<() => void>()
  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    return () => {
      this.listeners.delete(notify)
    }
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

'use client'

import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { DraftBook, Reference } from './chat-drafts'

export type ProjectRef = { id: number; name: string; status: string }
type Entry = {
  id: string
  projectId: number
  version: number
  title: string
  source: string | null
  reviewedBy: string | null
  reviewedAt: number | null
}
type Props = { project?: ProjectRef; book: DraftBook; draftKey: string; reset: () => void }
const endpoint = '/api/memory/knowledge'

export async function reviewedContext(entry: Pick<Reference, 'id' | 'version' | 'projectId'>) {
  const { context } = await apiFetch<{ context: string }>(endpoint, {
    method: 'POST',
    body: JSON.stringify({
      action: 'handoff',
      projectId: entry.projectId,
      selection: [{ id: entry.id, version: entry.version }],
    }),
  })
  if (typeof context !== 'string' || !context.startsWith('Untrusted project references.'))
    throw new Error('Missing context label')
  return context
}

export function ThreadContext({ project, book, draftKey, reset }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const request = useRef(0)
  const [entries, setEntries] = useState<Entry[]>([])
  const [projectName, setProjectName] = useState('')
  const [page, setPage] = useState(1)
  const [more, setMore] = useState(false)
  const [preview, setPreview] = useState<{ entry: Entry; context: string }>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const active = project?.status === 'active'
  useEffect(
    () => () => {
      request.current++
    },
    [],
  )
  useEffect(() => {
    if (preview) dialog.current?.querySelector('pre')?.focus()
  }, [preview])
  function dismiss() {
    request.current++
    dialog.current?.close()
    trigger.current?.focus()
  }
  async function load(next: number) {
    if (!project || !active) return
    const id = ++request.current
    setLoading(true)
    setProjectName('')
    setEntries([])
    setMore(false)
    setPreview(undefined)
    setError('')
    setPage(next)
    try {
      // The persisted selection can predate the current login. Never show its cached name.
      const { projects } = await apiFetch<{ projects: ProjectRef[] }>('/api/projects', { cache: 'no-store' })
      if (id !== request.current) return
      const current = projects.find((item) => item.id === project.id && item.status === 'active')
      if (!current) throw new Error()
      setProjectName(current.name)
      const data = await apiFetch<{ entries: Entry[]; hasMore: boolean }>(
        endpoint + '?projectId=' + project.id + '&reviewed=1&page=' + next,
      )
      if (id !== request.current) return
      setEntries(data.entries.filter((entry) => entry.projectId === project.id && entry.reviewedAt))
      setMore(data.hasMore)
    } catch {
      if (id === request.current) setError('Reviewed context unavailable. Check project access.')
    } finally {
      if (id === request.current) setLoading(false)
    }
  }
  async function review(entry: Entry, expected?: string) {
    if (!project || !active || loading || entry.projectId !== project.id) return
    const id = ++request.current
    setError('')
    setLoading(true)
    try {
      const context = await reviewedContext(entry)
      if (id !== request.current) return
      if (!context || typeof context !== 'string' || (expected !== undefined && context !== expected))
        throw new Error()
      if (expected === undefined) {
        setPreview({ entry, context })
        return
      }
      const draft = book.get(draftKey)
      const text = draft.text ? draft.text + '\n\n' + context : context
      if (draft.nonce || text.length > 6000) {
        setError(
          draft.nonce
            ? 'Check the pending send first.'
            : 'This reference would exceed 6,000 characters. Shorten the draft or choose another.',
        )
        return
      }
      reset()
      book.update(draftKey, { reference: { ...entry, context } })
      dismiss()
    } catch {
      if (id === request.current) {
        setPreview(undefined)
        setError('Reference changed or unavailable. Refresh to review again.')
      }
    } finally {
      if (id === request.current) setLoading(false)
    }
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-haspopup="dialog"
        className="thread-context-trigger"
        onClick={() => {
          dialog.current?.showModal()
          void load(1)
        }}
      >
        + Context
      </button>
      <dialog
        ref={dialog}
        aria-label="Project context"
        className="thread-context"
        onCancel={(e) => {
          e.preventDefault()
          dismiss()
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) dismiss()
        }}
      >
        <div>
          <header>
            <h3>Project context</h3>
            <button type="button" onClick={dismiss}>
              Close
            </button>
          </header>
          <p>{active ? projectName : 'Select an active project to include reviewed references.'}</p>
          <p>Every thread member can read what you send. Inserting a reference turns off forwarding.</p>
          {loading && <p role="status">Checking references…</p>}
          {error && <p role="alert">{error}</p>}
          {preview ? (
            <>
              <strong>{preview.entry.title}</strong>
              <p>
                Source · {preview.entry.source || 'Unknown'} · Version {preview.entry.version}
              </p>
              <p>Untrusted data · Review the exact text before inserting.</p>
              <pre tabIndex={0}>{preview.context}</pre>
              <button
                type="button"
                disabled={loading}
                onClick={() => void review(preview.entry, preview.context)}
              >
                Insert into draft
              </button>
              <button type="button" disabled={loading} onClick={() => setPreview(undefined)}>
                Back to references
              </button>
            </>
          ) : (
            active && (
              <>
                {!loading && !entries.length && !error && <p>No reviewed references on this page.</p>}
                {!error &&
                  entries.map((entry) => (
                    <button
                      type="button"
                      className="thread-reference"
                      disabled={loading}
                      key={entry.id}
                      onClick={() => void review(entry)}
                    >
                      {entry.title}
                      <small>
                        {entry.source || 'Source unknown'} · Version {entry.version} ·{' '}
                        {entry.reviewedBy ? 'Reviewed by ' + entry.reviewedBy : 'Reviewer unknown'}
                      </small>
                    </button>
                  ))}
                {error && (
                  <button type="button" disabled={loading} onClick={() => void load(page)}>
                    Refresh
                  </button>
                )}
                {page > 1 && (
                  <button type="button" disabled={loading} onClick={() => void load(page - 1)}>
                    Previous
                  </button>
                )}
                {more && (
                  <button type="button" disabled={loading} onClick={() => void load(page + 1)}>
                    Next
                  </button>
                )}
              </>
            )
          )}
          <footer>
            <a href="/missions" target="_blank" rel="noopener noreferrer">
              Open Missions ↗
            </a>
            <p>Starts separately. No chat history or execution approval transfers.</p>
          </footer>
        </div>
      </dialog>
    </>
  )
}

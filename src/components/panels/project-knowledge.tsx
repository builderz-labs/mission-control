'use client'

import { useEffect, useState } from 'react'
import { apiFetch } from '@/lib/api-client'
import type { KnowledgeEntry } from '@/lib/project-knowledge'

type Project = { id: number, name: string, status: string }
type Page = { entries: KnowledgeEntry[], hasMore: boolean }
const endpoint = '/api/memory/knowledge'
const field = 'block w-full min-w-0 mt-1 rounded border border-border bg-background px-3 py-2 text-foreground'
const action = 'rounded px-3 py-1.5 hover:bg-secondary disabled:opacity-50'
const primary = 'rounded px-3 py-1.5 bg-primary text-primary-foreground disabled:opacity-50'

function useResource<T>(url: string) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ url: string, revision: number, data?: T, error?: string }>()
  useEffect(() => {
    const controller = new AbortController()
    apiFetch<T>(url, { signal: controller.signal, cache: 'no-store' }).then(data => {
      if (!controller.signal.aborted) setResult({ url, revision, data })
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ url, revision, error: 'Could not load this view.' })
    })
    return () => controller.abort()
  }, [url, revision])
  return {
    ...(result?.url === url && result.revision === revision ? result : {}),
    refresh: () => setRevision(value => value + 1),
  }
}

export function ProjectKnowledge({ canEdit }: { canEdit: boolean }) {
  const { data, error, refresh } = useResource<{ projects: Project[] }>('/api/projects?includeArchived=1')
  const [projectId, setProjectId] = useState(0)
  return (
    <section aria-label="Project knowledge" className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6 text-sm [overflow-wrap:anywhere] [&_button]:min-h-11 [&_select]:min-h-11 [&_input]:min-h-11 [&_summary]:min-h-11 [&_summary]:cursor-pointer [&_summary]:py-3 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-ring">
      <div className="mx-auto max-w-3xl space-y-4">
        <h2 className="text-lg font-semibold">Project knowledge</h2>
        {error ? <p role="alert">{error} <button className={action} onClick={refresh}>Retry</button></p>
          : !data ? <p role="status">Loading projects…</p>
          : !data.projects.length ? <p>No projects available.</p>
          : <label className="block max-w-sm">Project
            <select className={field} value={projectId} onChange={event => setProjectId(Number(event.target.value))}>
              <option value={0}>Choose a project</option>
              {data.projects.map(p => <option key={p.id} value={p.id}>{p.name}{p.status === 'archived' ? ' (archived)' : ''}</option>)}
            </select>
          </label>}
        {projectId > 0 && <Entries key={projectId} projectId={projectId} canEdit={canEdit} archived={data?.projects.find(p => p.id === projectId)?.status !== 'active'} />}
      </div>
    </section>
  )
}

function Provenance({ entry }: { entry: KnowledgeEntry }) {
  return (
    <div className="space-y-2">
      <p className="whitespace-pre-wrap">{entry.body}</p>
      <p>Source · {entry.source || 'Unknown'}</p>
      <p className="text-muted-foreground">v{entry.version} · {entry.author} · {new Date(entry.createdAt * 1000).toLocaleString()}</p>
      {entry.reviewedAt && <p>Reviewed by {entry.reviewedBy} · {new Date(entry.reviewedAt * 1000).toLocaleString()}</p>}
    </div>
  )
}

function History({ entry }: { entry: KnowledgeEntry }) {
  const [page, setPage] = useState(1)
  const { data, error, refresh } = useResource<Page>(`${endpoint}?projectId=${entry.projectId}&id=${entry.id}&page=${page}`)
  if (error) return <p role="alert">{error} <button className={action} onClick={refresh}>Retry</button></p>
  if (!data) return <p role="status">Loading history…</p>
  return (
    <div className="border-l border-border pl-3">
      {data.entries.map(version => (
        <details key={version.version}>
          <summary>v{version.version} · {version.kind} · {version.title} · {version.reviewedAt ? 'Reviewed' : 'Unreviewed'}</summary>
          <Provenance entry={version} />
        </details>
      ))}
      {page > 1 && <button className={action} onClick={() => setPage(page - 1)}>Newer versions</button>}
      {data.hasMore && <button className={action} onClick={() => setPage(page + 1)}>Older versions</button>}
    </div>
  )
}

function Entries({ projectId, canEdit, archived }: { projectId: number, canEdit: boolean, archived: boolean }) {
  const [page, setPage] = useState(1)
  const { data, error, refresh } = useResource<Page>(`${endpoint}?projectId=${projectId}&page=${page}`)
  const [editing, setEditing] = useState<KnowledgeEntry | 'new' | null>(null)
  const [deleting, setDeleting] = useState<string>()
  const [history, setHistory] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [notice, setNotice] = useState('')

  async function submit(command: Record<string, unknown>, message: string) {
    if (busy) return
    setBusy(true)
    setFailure('')
    setNotice('')
    try {
      await apiFetch(endpoint, { method: 'POST', body: JSON.stringify({ projectId, ...command }) })
      setEditing(null)
      setDeleting(undefined)
      setHistory(undefined)
      setPage(1)
      refresh()
      setNotice(message)
    } catch (reason) {
      setFailure(reason instanceof Error ? reason.message : 'Could not save. Refresh to check the latest version.')
    } finally { setBusy(false) }
  }

  const original = editing === 'new' ? null : editing
  if (editing && canEdit) return (
    <form className="space-y-3" onSubmit={event => {
      event.preventDefault()
      const fields = Object.fromEntries(new FormData(event.currentTarget))
      void submit(original ? { ...fields, action: 'edit', id: original.id, version: original.version }
        : { ...fields, action: 'create' }, 'Saved for review.')
    }}>
      <h3 className="font-medium">{original ? 'Edit entry' : 'New entry'}</h3>
      <label className="block">Type<select name="kind" className={field} defaultValue={original?.kind}>
        <option value="decision">Decision</option><option value="guidance">Reusable guidance</option>
      </select></label>
      <label className="block">Title<input className={field} name="title" defaultValue={original?.title} maxLength={140} required /></label>
      <label className="block">Details<textarea name="body" className={field} defaultValue={original?.body} rows={5} maxLength={4000} required /></label>
      <label className="block">Source (optional)<input className={field} name="source" defaultValue={original?.source ?? ''} maxLength={500} /></label>
      <p className="text-muted-foreground">Each version needs review before you can include it in a handoff. Leave out secrets.</p>
      {failure && <p role="alert">{failure}</p>}
      <div className="flex flex-wrap gap-2">
        <button className={primary} disabled={busy}>{busy ? 'Saving…' : 'Save for review'}</button>
        <button className={action} type="button" disabled={busy} onClick={() => { setEditing(null); setFailure('') }}>Cancel</button>
      </div>
    </form>
  )

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {canEdit && !archived && data && <button className={primary} disabled={busy} onClick={() => { setFailure(''); setEditing('new') }}>New entry</button>}
        <button className={action} disabled={busy} onClick={() => { refresh(); setFailure(''); setNotice(''); setDeleting(undefined); setHistory(undefined) }}>Refresh</button>
      </div>
      {(error || failure) && <p role="alert">{error || failure}</p>}
      <p role="status">{!data && !error ? 'Loading entries…' : notice}</p>
      {data && <p className="text-muted-foreground">{archived ? 'Archived project. Entries are excluded from handoffs.' : 'Treat notes as reference material. Only reviewed versions can be selected for handoffs.'}</p>}
      {data?.entries.length === 0 && <p>No entries on this page.</p>}
      {data?.entries.map(entry => {
        const ref = { id: entry.id, version: entry.version }
        return (
          <article key={entry.id} className="space-y-2 border-t border-border pt-4">
            <p className="text-muted-foreground">{entry.kind === 'decision' ? 'Decision' : 'Reusable guidance'} · {entry.reviewedAt ? 'Reviewed' : 'Needs review'}</p>
            <h3 className="font-semibold">{entry.title}</h3>
            <Provenance entry={entry} />
            <div className="flex flex-wrap gap-1">
              {canEdit && !archived && !entry.reviewedAt && <button className={action} disabled={busy} onClick={() => submit({ ...ref, action: 'review' }, 'Marked as reviewed.')}>Mark reviewed</button>}
              <button className={action} aria-expanded={history === entry.id} onClick={() => setHistory(history === entry.id ? undefined : entry.id)}>Version history</button>
              {canEdit && <>
                {!archived && <button className={action} disabled={busy} onClick={() => { setEditing(entry); setFailure('') }}>Edit</button>}
                <button className={action} disabled={busy} onClick={() => setDeleting(entry.id)}>Delete</button>
              </>}
            </div>
            {canEdit && deleting === entry.id && <div>
              <p>Delete all versions of “{entry.title}”? Copies in existing drafts or messages will remain.</p>
              <button className={action} disabled={busy} onClick={() => setDeleting(undefined)}>Cancel</button>
              <button className={primary} disabled={busy} onClick={() => submit({ ...ref, action: 'delete' }, 'All versions deleted.')}>Delete all versions</button>
            </div>}
            {history === entry.id && <History entry={entry} />}
          </article>
        )
      })}
      {page > 1 && <button className={action} disabled={busy} onClick={() => setPage(page - 1)}>Previous page</button>}
      {data?.hasMore && <button className={action} disabled={busy} onClick={() => setPage(page + 1)}>Next page</button>}
    </>
  )
}

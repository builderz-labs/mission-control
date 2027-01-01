'use client'

import { useEffect, useRef, useState } from 'react'
import { DraftBook, useDraft } from './chat-drafts'
import { AgentAvatar } from '@/components/ui/agent-avatar'
import { apiFetch, ApiError } from '@/lib/api-client'

type Agent = { id: number; name: string }
type Thread = { id: number; roster: string; unread: number }
type Turn = {
  id: number
  sender: string
  recipient: string
  body: string
  state: string
  created: number
  reply?: string
  tools: number
  task?: number
  decided_by?: number
  decided_at?: number
  seq: number
  parent?: number
}
type Page = {
  receipt?: number
  destinations: Record<string, string | null>
  threads: Thread[]
  rows: Turn[]
  cursor: number
  more: boolean
}
const endpoint = '/api/chat/threads'
const post = (input: unknown) =>
  apiFetch<{ thread?: number }>(endpoint, { method: 'POST', body: JSON.stringify(input) })
const states: Record<string, string> = {
  saved: 'Saved to inbox',
  queued: 'Queued',
  offline: 'Saved · No bound session',
  unsupported: 'Saved · Runtime unavailable',
  accepted: 'Accepted by gateway',
  sending: 'Sending',
  streaming: 'Reply in progress',
  delivered: 'Delivered',
  replied: 'Replied',
  unknown: 'Delivery uncertain · Check the session before sending again',
  approval: 'Needs your approval',
  denied: 'Handoff declined',
  expired: 'Handoff expired',
  blocked: 'Saved · Forwarding blocked',
  interrupted: 'Reply interrupted',
}
const button =
  'min-h-9 rounded-md px-2 text-sm font-medium hover:bg-secondary focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50'
const field =
  'w-full min-w-0 rounded-md bg-secondary p-2 text-sm focus-visible:outline-2 focus-visible:outline-primary'
function merge(current: Turn[], updates: Turn[]) {
  const turns = new Map(current.map((t) => [t.id, t]))
  for (const turn of updates)
    if ((turns.get(turn.id)?.seq ?? 0) <= turn.seq || !turn.seq) turns.set(turn.id, turn)
  return Array.from(turns.values()).sort((a, b) => a.id - b.id)
}

export function ThreadInbox({ sessions, book }: { sessions: () => void; book?: DraftBook }) {
  const [local] = useState(() => new DraftBook())
  const [agents, setAgents] = useState<Agent[]>([])
  const [threads, setThreads] = useState<Thread[]>([])
  const [active, setActive] = useState<number>()
  const [group, setGroup] = useState<number[]>([])
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [back, setBack] = useState(false)
  const [narrow, setNarrow] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  const selection = useRef(0)
  const [unavailable, setUnavailable] = useState(false)
  const name = (key: string) =>
    key.startsWith('u') ? 'You' : agents.find((a) => 'a' + a.id === key)?.name || 'Unavailable agent'
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 768))
    observer.observe(container.current!)
    apiFetch<{ agents: Agent[] }>('/api/agents')
      .then((data) => setAgents(data.agents))
      .catch(() => setError('Agent list unavailable'))
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    let live = true
    let loading = false
    async function load() {
      if (loading) return
      loading = true
      try {
        const data = await apiFetch<Page>(endpoint)
        if (live) {
          setThreads(data.threads)
          setUnavailable(false)
        }
      } catch {
        if (live) setUnavailable(true)
      } finally {
        loading = false
      }
    }
    void load()
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, 5000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [refresh])
  function choose(id: number) {
    selection.current++
    setActive(id)
    setBack(false)
    setCreating(false)
    setGroup([])
    setError('')
  }
  async function open(ids: number[]) {
    const request = ++selection.current
    try {
      const data = await post({ action: 'open', agents: ids })
      if (request !== selection.current) return
      if (data.thread) {
        choose(data.thread)
        setRefresh((r) => r + 1)
      }
    } catch {
      if (request === selection.current)
        setError('Could not open this conversation. Check your operator access.')
    }
  }
  const selected = threads.find((t) => t.id === active)
  const listOnly = narrow && (!selected || back)
  return (
    <div ref={container} className="flex h-full min-w-0 bg-card text-foreground">
      <aside
        hidden={narrow && !listOnly}
        className={
          narrow ? 'w-full overflow-y-auto' : 'w-64 shrink-0 overflow-y-auto border-r border-border/70'
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border/70 p-3">
          <h2 className="font-semibold">Threads</h2>
          <button className={button} onClick={sessions}>
            Sessions ↗
          </button>
        </div>
        {(unavailable || error) && (
          <p role="status" className="p-3 text-sm">
            {error || 'Threads unavailable. Check your connection and operator access.'}
          </p>
        )}
        <div aria-live="polite">
          {threads.map((t) => {
            const ids: number[] = JSON.parse(t.roster)
            const title = ids.map((n) => name('a' + n)).join(', ')
            return (
              <button
                key={t.id}
                aria-current={active === t.id}
                onClick={() => choose(t.id)}
                className={
                  'flex w-full items-center gap-2 border-b border-border/70 p-3 text-left hover:bg-secondary ' +
                  (active === t.id ? 'bg-primary/10' : '')
                }
              >
                <AgentAvatar name={title} size="sm" />
                <span className="min-w-0 flex-1 text-sm font-semibold [overflow-wrap:anywhere]">
                  {title}
                  {t.unread > 0 && (
                    <span
                      className="mt-1 block w-fit rounded-full bg-primary px-2 text-xs text-primary-foreground"
                      aria-label={t.unread + ' unread'}
                    >
                      {t.unread} unread
                    </span>
                  )}
                </span>
              </button>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-1 p-3">
          <h3 className="text-sm font-semibold">Agents</h3>
          <button
            className={button}
            aria-expanded={creating}
            onClick={() => {
              setCreating(!creating)
              setGroup([])
            }}
          >
            {creating ? 'Cancel' : 'New group'}
          </button>
        </div>
        {creating && (
          <div className="px-3 text-sm">
            <p>Choose 2–8 agents. Every member can read the thread.</p>
            <button className={button} disabled={group.length < 2} onClick={() => open(group)}>
              Open group ({group.length})
            </button>
          </div>
        )}
        {agents.map((a) => (
          <button
            key={a.id}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-secondary [overflow-wrap:anywhere]"
            aria-pressed={creating ? group.includes(a.id) : undefined}
            disabled={creating && group.length >= 8 && !group.includes(a.id)}
            onClick={() =>
              creating
                ? setGroup(group.includes(a.id) ? group.filter((n) => n !== a.id) : [...group, a.id])
                : open([a.id])
            }
          >
            <AgentAvatar name={a.name} size="sm" />
            {a.name}
            {creating && group.includes(a.id) ? ' ✓' : ''}
          </button>
        ))}
        {!agents.length && (
          <p className="px-3 text-sm text-muted-foreground">
            Register an agent in Agents, or open Sessions to continue a local session.
          </p>
        )}
      </aside>
      {selected ? (
        <div hidden={listOnly} className="min-w-0 flex-1">
          <Conversation
            book={book ?? local}
            key={selected.id}
            thread={selected.id}
            ids={JSON.parse(selected.roster)}
            name={name}
            back={narrow ? () => setBack(true) : undefined}
            visible={!listOnly}
            changed={() => setRefresh((r) => r + 1)}
          />
        </div>
      ) : (
        !narrow && (
          <div className="m-auto max-w-sm p-5">
            <h2 className="text-lg font-semibold">Start a conversation</h2>
            <p className="mt-2 text-sm text-muted-foreground">
              Choose an agent or create a group. Messages stay in the shared thread unless you choose OpenClaw
              delivery.
            </p>
          </div>
        )
      )}
    </div>
  )
}

type Props = {
  book: DraftBook
  thread: number
  ids: number[]
  name: (key: string) => string
  back?: () => void
  visible: boolean
  changed: () => void
}
function Conversation({ book, thread, ids, name, back, visible, changed }: Props) {
  const [rows, setRows] = useState<Turn[]>([])
  const [more, setMore] = useState(false)
  const key = 'thread:' + thread
  const { text: draft, recipient = ids.length === 1 ? 'a' + ids[0] : '', nonce } = useDraft(book, key)
  const [lastSync, setLastSync] = useState('')
  const [receipt, setReceipt] = useState('')
  const [routes, setRoutes] = useState<Record<string, string | null>>({})
  const [staged, setStaged] = useState('')
  const gateway = Boolean(staged)
  const busy = useRef(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const [offline, setOffline] = useState(false)
  const [choice, setChoice] = useState<{
    id: number
    action: string
    seq?: number
    destination?: string | null
  }>()
  const [title, setTitle] = useState('')
  const [revision, setRevision] = useState(0)
  const scroll = useRef<HTMLDivElement>(null)

  const opener = useRef<HTMLElement | null>(null)
  const confirmation = useRef<HTMLFormElement>(null)
  function cancel() {
    setChoice(undefined)
    opener.current?.focus()
  }
  useEffect(() => {
    if (!visible) {
      setStaged('')
      setChoice(undefined)
    }
  }, [visible])
  useEffect(() => {
    if (!choice) return
    const row = rows.find((t) => t.id === choice.id)
    if (
      !row ||
      (choice.action === 'task'
        ? row.task
        : row.seq !== choice.seq || row.state !== (choice.action === 'retry' ? 'offline' : 'approval'))
    ) {
      setChoice(undefined)
      if (!busy.current) setFailure('This message changed. Review the current status.')
    }
  }, [choice, rows])
  useEffect(() => {
    if (!choice) return
    const form = confirmation.current
    form?.querySelector<HTMLElement>('input,p')?.focus()
    const dismiss = (e: PointerEvent) => {
      if (!busy.current && !form?.contains(e.target as Node)) setChoice(undefined)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [choice])
  const cursor = useRef(0)
  const unread = useRef(new Set<number>())
  const pinned = useRef(true)
  const notify = useRef(changed)
  useEffect(() => {
    notify.current = changed
  }, [changed])
  useEffect(() => {
    if (!visible) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function sync() {
      let delay = 2000
      try {
        if (document.hidden) return
        const after = cursor.current
        const page = await apiFetch<Page>(
          endpoint +
            '?thread=' +
            thread +
            (after ? '&after=' + after : '') +
            (nonce ? '&nonce=' + nonce : ''),
        )
        if (!live) return
        setLastSync(new Date().toLocaleTimeString())
        if (nonce && page.receipt && book.get(key).nonce === nonce) {
          book.resolve(key, nonce)
          setStaged('')
          setFailure('')
          setReceipt('Saved as message #' + page.receipt + '. Check history for delivery.')
        }
        setOffline(false)
        setRoutes(page.destinations)
        if (!after) setMore(page.more)
        cursor.current = page.cursor
        if (page.rows.length) {
          for (const t of page.rows) unread.current.add(t.id)
          setRows((prev) => merge(prev, page.rows))
          if (page.rows.some((t) => ['sending', 'streaming', 'accepted'].includes(t.state))) delay = 450
        }
        if (after && page.more) {
          delay = 0
          return
        }
        if (unread.current.size && pinned.current && !document.hidden) {
          const ids = [...unread.current].slice(0, 100)
          await post({ action: 'read', thread, ids, cursor: page.cursor })
          for (const id of ids) unread.current.delete(id)
          if (live) notify.current()
        }
      } catch {
        if (live) setOffline(true)
      } finally {
        if (live) timer = setTimeout(sync, delay)
      }
    }
    void sync()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [thread, revision, visible, book, key, nonce])
  useEffect(() => {
    if (visible && pinned.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [rows, visible])
  async function older() {
    const node = scroll.current!
    const height = node.scrollHeight
    pinned.current = false
    try {
      const data = await apiFetch<Page>(endpoint + '?thread=' + thread + '&before=' + rows[0].id)
      for (const row of data.rows) unread.current.add(row.id)
      setRows((prev) => merge(data.rows, prev))
      setMore(data.more)
      requestAnimationFrame(() => {
        node.scrollTop += node.scrollHeight - height
      })
    } catch {
      setFailure('Could not load older messages.')
    }
  }
  const destination = routes[recipient]
  const stale = gateway && (offline || !destination || destination !== staged)
  async function submit() {
    if (busy.current || book.get(key).nonce || stale || !draft.trim() || !recipient) return
    busy.current = true
    setPending(true)
    setFailure('')
    pinned.current = true
    const sendId = crypto.randomUUID()
    try {
      setReceipt('')
      book.update(key, { nonce: sendId })
      const request = post({
        action: 'send',
        thread,
        recipient,
        body: draft,
        nonce: sendId,
        gateway,
        destination: gateway ? staged : undefined,
      })
      await request
      book.resolve(key, sendId)
      setStaged('')
    } catch (error) {
      if (book.get(key).nonce !== sendId) return
      if (error instanceof ApiError && [400, 403, 422, 429].includes(error.status)) {
        setStaged('')
        book.update(key, { nonce: undefined })
        setFailure('Message rejected. Draft retained. Review recipient and access.')
      } else setFailure('Send unconfirmed. Checking the original send ID.')
    } finally {
      busy.current = false
      setPending(false)
      setRevision((r) => r + 1)
      changed()
    }
  }
  async function confirm() {
    if (!choice || busy.current) return
    if (choice.action === 'task' && !title.trim()) return
    busy.current = true
    setPending(true)
    setFailure('')
    try {
      if (choice.action === 'task')
        await apiFetch('/api/tasks', {
          method: 'POST',
          body: JSON.stringify({ chat_turn_id: choice.id, title: title.trim() }),
        })
      else await post({ ...choice, thread })
      setChoice(undefined)
    } catch {
      setChoice(undefined)
      setFailure('Action unconfirmed or already decided. Refreshing status without resubmitting.')
    } finally {
      busy.current = false
      setPending(false)
      setRevision((r) => r + 1)
      changed()
    }
  }
  return (
    <section className="flex h-full min-w-0 flex-col overflow-y-auto">
      <header className="flex flex-wrap items-center gap-2 border-b border-border/70 p-3">
        {back && (
          <button className={button} onClick={back}>
            ← Back
          </button>
        )}
        <h2 className="min-w-0 flex-1 basis-36 font-semibold [overflow-wrap:anywhere]">
          {ids.map((n) => name('a' + n)).join(', ')}
        </h2>
        {lastSync && <span className="text-xs text-foreground/80">Last sync {lastSync}</span>}
        {offline && (
          <span role="status" className="text-sm">
            Reconnecting…
          </span>
        )}
      </header>
      <div
        ref={scroll}
        role="log"
        aria-label="Conversation"
        tabIndex={0}
        className="min-h-40 flex-1 overflow-y-auto px-4 py-2"
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
        }}
      >
        {more && (
          <button className={button} onClick={older}>
            Earlier messages
          </button>
        )}
        {!rows.length && (
          <p className="py-4 text-sm text-muted-foreground">
            All members can read this conversation. Only the selected recipient receives the request.
          </p>
        )}
        {rows.map((t, i) => {
          const grouped =
            i > 0 &&
            rows[i - 1].sender === t.sender &&
            rows[i - 1].recipient === t.recipient &&
            !rows[i - 1].reply
          return (
            <article className={'min-w-0 [overflow-wrap:anywhere] ' + (grouped ? 'pb-2' : 'py-3')} key={t.id}>
              {!grouped && (
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <AgentAvatar name={name(t.sender)} size="sm" />
                  <strong>{name(t.sender)}</strong> → {name(t.recipient)}
                  <time className="text-xs tabular-nums text-muted-foreground">
                    {new Date(t.created * 1000).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </time>
                </div>
              )}
              <p className="my-1 whitespace-pre-wrap text-sm leading-relaxed">{t.body}</p>
              <div
                className="flex flex-wrap items-center gap-1"
                onClickCapture={(e) => {
                  if (e.target instanceof HTMLButtonElement) opener.current = e.target
                }}
              >
                <span className="mr-2 text-xs text-foreground/80">{states[t.state] || t.state}</span>
                {t.decided_by && t.decided_at && (
                  <span className="text-xs">
                    {t.parent ? (t.state === 'denied' ? 'Declined' : 'Handoff approved') : 'Retry requested'}{' '}
                    by operator #{t.decided_by} · {new Date(t.decided_at * 1000).toLocaleString()}
                  </span>
                )}
                {t.state === 'unknown' && (
                  <button
                    className={button}
                    onClick={() => {
                      setRevision((r) => r + 1)
                    }}
                  >
                    Check status
                  </button>
                )}
                {t.state === 'offline' && (
                  <button
                    className={button}
                    onClick={() =>
                      setChoice({ id: t.id, action: 'retry', seq: t.seq, destination: routes[t.recipient] })
                    }
                  >
                    Retry to {name(t.recipient)}
                  </button>
                )}
                {t.state === 'approval' &&
                  ['approve', 'deny'].map((action) => (
                    <button
                      className={button}
                      key={action}
                      onClick={() =>
                        setChoice({
                          id: t.id,
                          action,
                          seq: t.seq,
                          destination: action === 'deny' ? undefined : routes[t.recipient],
                        })
                      }
                    >
                      {action === 'approve' ? 'Approve handoff' : 'Decline'}
                    </button>
                  ))}
                {t.task ? (
                  <a className="text-sm underline" href={'/tasks?taskId=' + t.task}>
                    Task #{t.task}
                  </a>
                ) : (
                  t.state !== 'approval' && (
                    <button
                      className={button}
                      aria-expanded={choice?.id === t.id && choice.action === 'task'}
                      onClick={() => {
                        setTitle('')
                        setChoice({ id: t.id, action: 'task' })
                      }}
                    >
                      + Task
                    </button>
                  )
                )}
              </div>
              {choice?.id === t.id && (
                <form
                  ref={confirmation}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !busy.current) {
                      e.preventDefault()
                      cancel()
                    }
                  }}
                  className="my-2 border-l-2 border-primary pl-3 text-sm"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void confirm()
                  }}
                >
                  {choice.action === 'task' ? (
                    <label>
                      Workspace task title
                      <input
                        required
                        maxLength={200}
                        className={field}
                        value={title}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                      Only this title will be shared. Workspace routing and sync apply.
                    </label>
                  ) : (
                    <p tabIndex={-1}>
                      {choice.action === 'deny'
                        ? 'Decline the handoff to ' + name(t.recipient) + '?'
                        : !choice.destination || routes[t.recipient] !== choice.destination
                          ? 'No matching OpenClaw binding. Review the destination before retrying.'
                          : (choice.action === 'approve' ? 'Handoff to ' : 'Retry delivery to ') +
                            name(t.recipient) +
                            ' via OpenClaw · ' +
                            choice.destination +
                            '? This forwards only the message above. It cannot approve execution.'}
                    </p>
                  )}
                  <button
                    disabled={
                      pending ||
                      (offline && choice.action !== 'task') ||
                      (choice.action === 'task' && !title.trim()) ||
                      (['retry', 'approve'].includes(choice.action) &&
                        (!choice.destination || choice.destination !== routes[t.recipient]))
                    }
                    className={button}
                  >
                    {choice.action === 'approve'
                      ? 'Confirm handoff'
                      : choice.action === 'deny'
                        ? 'Confirm decline'
                        : choice.action === 'task'
                          ? 'Create workspace task'
                          : 'Confirm retry'}
                  </button>
                  <button type="button" className={button} disabled={pending} onClick={cancel}>
                    Cancel
                  </button>
                </form>
              )}
              {t.tools > 0 && (
                <details className="mc-operation my-2 border-l border-border pl-3 text-xs text-foreground/80">
                  <summary className="cursor-pointer">Tool activity ({t.tools})</summary>
                  <p>Tool starts recorded. Names, inputs and results withheld.</p>
                </details>
              )}
              {t.reply && (
                <div className="mt-2 border-l border-border pl-3 text-sm">
                  <strong>{name(t.recipient)}</strong>
                  <p className="whitespace-pre-wrap leading-relaxed">{t.reply}</p>
                </div>
              )}
            </article>
          )
        })}
      </div>
      <form
        className="shrink-0 border-t border-border/70 p-3"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        {nonce && !pending && (
          <div role="status" className="text-sm">
            Unconfirmed. No automatic resend.
            <button type="button" className={button} onClick={() => setRevision((r) => r + 1)}>
              Check status
            </button>
            <button
              type="button"
              className={button}
              onClick={() => {
                setStaged('')
                book.update(key, { nonce: undefined })
                setFailure('Previous delivery unknown. Sending again may duplicate it.')
              }}
            >
              Edit as new message
            </button>
          </div>
        )}
        {receipt && (
          <p role="status" className="text-sm">
            {receipt}
          </p>
        )}
        {failure && (
          <p role="alert" className="text-sm">
            {failure}
          </p>
        )}
        <fieldset
          disabled={pending || !!nonce}
          className="flex min-w-0 flex-wrap items-center gap-2 [overflow-wrap:anywhere]"
        >
          {ids.length > 1 && (
            <select
              aria-label="Recipient"
              required
              className={field}
              value={recipient}
              onChange={(e) => {
                setStaged('')
                book.update(key, { recipient: e.target.value })
              }}
            >
              <option value="">Choose recipient</option>
              {ids.map((id) => (
                <option key={id} value={'a' + id}>
                  {name('a' + id)}
                </option>
              ))}
            </select>
          )}
          <textarea
            className={field + ' resize-none'}
            aria-label="Message"
            placeholder="Write a message"
            rows={2}
            maxLength={6000}
            value={draft}
            onChange={(e) => {
              book.update(key, { text: e.target.value })
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void submit()
              }
            }}
          />
          <p role="status" className="w-full text-xs text-foreground/80 [overflow-wrap:anywhere]">
            {!recipient
              ? 'Choose a recipient for your next message.'
              : stale
                ? 'Sending paused. Uncheck forwarding and review the changed destination.'
                : gateway
                  ? `Next message to ${name(recipient)} via OpenClaw (${staged}). Separate context, inherited model and effort.`
                  : `Next message to ${name(recipient)} · Local inbox only. Agent must poll.${destination ? '' : ' OpenClaw unavailable.'}`}
          </p>
          <label className="flex min-w-0 grow basis-36 items-center gap-2 text-sm">
            <input
              type="checkbox"
              disabled={!gateway && !destination}
              checked={gateway}
              onChange={(e) => {
                setStaged(e.target.checked ? destination || '' : '')
              }}
            />
            Forward to OpenClaw
          </label>
          <button
            className={button + ' bg-primary text-primary-foreground hover:text-foreground'}
            disabled={stale || !recipient || !draft.trim()}
          >
            {pending ? 'Working…' : gateway ? 'Send via OpenClaw' : 'Send to inbox'}
          </button>
        </fieldset>
      </form>
    </section>
  )
}

'use client'

import { useEffect, useCallback, useState, useRef } from 'react'
import { useMissionControl, type Conversation, type ChatAttachment, type Agent, type ChatMessage } from '@/store'
import { apiFetch, ApiError } from '@/lib/api-client'
import { useSmartPoll } from '@/lib/use-smart-poll'
import { createClientLogger } from '@/lib/client-logger'
import { DraftBook, useDraft } from './chat-drafts'
import { ConversationList } from './conversation-list'
import { MessageList } from './message-list'
import { ChatInput } from './chat-input'
import { Button } from '@/components/ui/button'
import { SessionMessage, shouldShowTimestamp, type SessionTranscriptMessage } from './session-message'
import { getSessionKindLabel, SessionKindAvatar } from './session-kind-brand'
import { TerminalView } from '@/components/terminal/terminal-view'
import { SplitPaneLayout, type SplitPane } from '@/components/terminal/split-pane-layout'

const log = createClientLogger('ChatWorkspace')

declare global {
  interface Window {
    __mcWebSocket?: WebSocket
  }
}

interface ChatWorkspaceProps {
  book?: DraftBook
  mode?: 'overlay' | 'embedded'
  onClose?: () => void
}

export function ChatWorkspace(props: ChatWorkspaceProps) {
  const { currentUser: user } = useMissionControl()
  if (!user) return null
  return <ScopedWorkspace key={JSON.stringify([user.tenant_id, user.workspace_id, user.id])} {...props} />
}

function ScopedWorkspace({ book: provided, mode = 'embedded', onClose }: ChatWorkspaceProps) {
  const [local] = useState(() => new DraftBook())
  const book = provided ?? local
  const {
    activeConversation,
    connection,
    setActiveConversation,
    setChatMessages,
    setConversations,
    addChatMessage,
    conversations,
    notifications,
    splitPanes,
    addSplitPane,
    removeSplitPane,
    clearSplitPanes,
  } = useMissionControl()

  const [agents, setAgents] = useState<Agent[]>([])
  const [deliveryNotice, setDeliveryNotice] = useState('')
  const [hasEarlier, setHasEarlier] = useState(false)
  const draftKey = 'legacy:' + activeConversation
  const { nonce, text } = useDraft(book, draftKey)
  const generation = useRef(0)
  const inflight = useRef(new Set<string>())
  const [forwardTo, setForwardTo] = useState('')
  const target =
    text.trim().match(/^@(\w+)\s/)?.[1] ??
    (activeConversation?.startsWith('agent_') ? activeConversation.slice(6) : '')
  const binding = agents.find((a) => a.name === target)?.session_key
  const destination = binding ? JSON.stringify([activeConversation, target, binding]) : ''
  const changedRoute = !!forwardTo && destination !== forwardTo
  useEffect(() => setForwardTo(''), [activeConversation, target])
  const [sync, setSync] = useState('')
  const [loaded, setLoaded] = useState<string | null>(null)
  useEffect(() => {
    const version = ++generation.current
    setChatMessages([])
    setLoaded(null)
    setSync('')
    setIsGenerating(false)
    return () => {
      generation.current = version + 1
    }
  }, [activeConversation, setChatMessages])

  const [showConversations, setShowConversations] = useState(true)
  const [isMobile, setIsMobile] = useState(false)
  const [focusMode, setFocusMode] = useState(false)
  const [isGenerating, setIsGenerating] = useState(false)
  const [transcriptKey, setTranscriptKey] = useState<string | null>(null)
  const [sessionTranscript, setSessionTranscript] = useState<SessionTranscriptMessage[]>([])
  const [sessionTranscriptLoading, setSessionTranscriptLoading] = useState(false)
  const [sessionTranscriptError, setSessionTranscriptError] = useState<string | null>(null)
  const [sessionReloadNonce, setSessionReloadNonce] = useState(0)

  const isOverlay = mode === 'overlay'
  const selectedConversation = conversations.find((c) => c.id === activeConversation)
  const selectedSession = selectedConversation?.session
  const transcriptScope = JSON.stringify([
    activeConversation,
    selectedSession?.sessionKind,
    selectedSession?.sessionKey,
    selectedSession?.sessionId,
  ])

  // Detect mobile
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 768)
    check()
    window.addEventListener('resize', check)
    return () => window.removeEventListener('resize', check)
  }, [])

  // On mobile, hide conversations when a conversation is selected
  useEffect(() => {
    if (isMobile && activeConversation) {
      setShowConversations(false)
    }
  }, [isMobile, activeConversation])

  // Load agents list
  useEffect(() => {
    let live = true
    async function loadAgents() {
      try {
        const data = await apiFetch<{ agents?: Agent[] }>('/api/agents')
        if (live && data.agents) setAgents(data.agents)
      } catch (err) {
        // Graceful degradation: apiFetch throws on non-2xx (where the
        // original `if (!res.ok) return` returned silently). Swallow here so
        // the agents list simply stays empty instead of crashing the panel.
        log.error('Failed to load agents:', err)
      }
    }

    loadAgents()
    return () => {
      live = false
    }
  }, [setAgents])

  // Load messages when conversation changes
  const loadMessages = useCallback(async (earlier = false) => {
    if (!activeConversation) return
    if (activeConversation.startsWith('session:')) {
      setChatMessages([])
      return
    }

    const version=generation.current
    const request=JSON.stringify([version,earlier,book.get(draftKey).nonce])
    if(inflight.current.has(request))return
    inflight.current.add(request)
    try {
      const original=book.get(draftKey).nonce
      const current = useMissionControl.getState().chatMessages.filter(m => m.conversation_id === activeConversation && m.id > 0)
      const before = earlier && current.length ? '&before=' + current[0].id : ''
      const data = await apiFetch<{ messages?: ChatMessage[]; total: number;receipt?:number }>(
        `/api/chat/messages?conversation_id=${encodeURIComponent(activeConversation)}&limit=100&latest=1${before}${original?'&nonce='+original:''}`
      )
      if(version!==generation.current)return
      if (data.messages && useMissionControl.getState().activeConversation === activeConversation) {
        const latest = useMissionControl.getState().chatMessages.filter(m => m.conversation_id === activeConversation)
        const merged = new Map(latest.filter(m => m.id > 0).map(m => [m.id, m]))
        for (const message of data.messages) merged.set(message.id, message)
        setChatMessages([...Array.from(merged.values()).sort((a, b) => a.id - b.id), ...latest.filter(m => m.id < 0)])
        setHasEarlier(merged.size < data.total)
        setLoaded(activeConversation)
        setSync('Last sync '+new Date().toLocaleTimeString())
        if(original && data.receipt && book.get(draftKey).nonce===original){
          book.resolve(draftKey,original)
          setDeliveryNotice('Saved as message #'+data.receipt+'. Gateway delivery unverified.')
        }
      }
    } catch (err) {
      // Graceful degradation: apiFetch throws on non-2xx (where the original
      // `if (!res.ok) return` returned silently). Swallow so the polling loader
      // keeps the current messages instead of throwing into the poller.
      if(version===generation.current)setSync('History unavailable. Check again.')
      log.error('Failed to load messages:', err)
    } finally {
      inflight.current.delete(request)
    }
  }, [activeConversation, setChatMessages,book,draftKey])

  useEffect(() => {
    setDeliveryNotice('')
    setHasEarlier(false)
    void loadMessages()
  }, [loadMessages])

  const online=connection.sseConnected
  const wasOnline=useRef(online)
  useEffect(()=>{
    if(online && !wasOnline.current){
      if(activeConversation?.startsWith('session:'))setSessionReloadNonce(n=>n+1)
      else void loadMessages()
    }
    wasOnline.current=online
  },[online,activeConversation,loadMessages])

  // Poll for new messages (visibility-aware). Also active for `session:`
  // conversations as a fallback when SSE drops — pauseWhenSseConnected makes
  // polling step aside whenever the live stream is healthy, so the only cost
  // when SSE works is a no-op tick. Without this, dropped SSE leaves the
  // /chat panel frozen until the user hits F5.
  //
  // Tunable via NEXT_PUBLIC_CHAT_POLL_INTERVAL_MS at build time. Default 1500.
  const chatPollIntervalMs = Number(
    process.env.NEXT_PUBLIC_CHAT_POLL_INTERVAL_MS,
  ) || 1500
  useSmartPoll(loadMessages, chatPollIntervalMs, {
    enabled: !!activeConversation,
    pauseWhenSseConnected: true,
  })

  // Close on Escape (overlay mode)
  useEffect(() => {
    if (!isOverlay || !onClose) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOverlay, onClose])

  // Keep the draft locked until this attempt has a receipt.
  const handleSend = async (content: string, attachments?: ChatAttachment[]) => {
    if (!activeConversation) return

    const mentionMatch = content.match(/^@(\w+)\s/)
    let to = mentionMatch ? mentionMatch[1] : null
    const cleanContent = mentionMatch ? content.slice(mentionMatch[0].length) : content

    if (!to && activeConversation.startsWith('agent_')) {
      to = activeConversation.replace('agent_', '')
    }

    if (changedRoute || (forwardTo && target !== to) || book.get(draftKey).nonce) return
    const original = crypto.randomUUID()
    const version = generation.current
    book.update(draftKey, { nonce: original })
    setForwardTo('')
    setIsGenerating(true)

    try {
      const data = await apiFetch<{
        message?: ChatMessage
        forward?: { delivered: boolean; reason?: string }
      }>('/api/chat/messages', {
        method: 'POST',
        body: JSON.stringify({
          from: 'human',
          to,
          nonce: original,
          content: cleanContent,
          conversation_id: activeConversation,
          message_type: 'text',
          attachments,
          forward: !!forwardTo,
          expectedBinding: forwardTo ? binding : undefined,
        }),
      })

      if (data.message) {
        book.resolve(draftKey, original)
        if (version !== generation.current) return
        addChatMessage(data.message)
        if (useMissionControl.getState().activeConversation === activeConversation)
          setDeliveryNotice(
            data.forward && !data.forward.delivered
              ? 'Saved but not delivered. Check the gateway session.'
              : '',
          )
      }
    } catch (err) {
      if (book.get(draftKey).nonce !== original) return
      if (err instanceof ApiError && [400, 403, 422, 429].includes(err.status)) {
        book.update(draftKey, { nonce: undefined })
        if (version === generation.current) setDeliveryNotice('Message rejected. Draft retained.')
      } else if (version === generation.current) void loadMessages()
    } finally {
      if (version === generation.current) setIsGenerating(false)
    }
  }

  // Abort active generation
  const handleAbort = useCallback(() => {
    if (!activeConversation) return
    // Try to send cancel RPC via websocket if available
    try {
      const ws = window.__mcWebSocket
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'req',
          method: 'chat.cancel',
          id: `mc-cancel-${Date.now()}`,
          params: { sessionId: activeConversation },
        }))
      }
    } catch (err) {
      log.error('Failed to send abort:', err)
    }
    setIsGenerating(false)
  }, [activeConversation])

  const handleNewConversation = (agentName: string) => {
    const convId = `agent_${agentName}`
    setActiveConversation(convId)
    if (isMobile) setShowConversations(false)
  }

  const handleBackToList = () => {
    setShowConversations(true)
    if (isMobile) setActiveConversation(null)
  }

  const canSendMessage =
    !!activeConversation &&
    !activeConversation.startsWith('session:')

  useEffect(() => {
    const sessionMeta = selectedSession
    if (!sessionMeta) {
      setSessionTranscript([])
      setSessionTranscriptError(null)
      return
    }

    let cancelled = false
    setSessionTranscriptLoading(true)
    setSessionTranscriptError(null)

    // Gateway sessions use the gateway transcript API
    const url =
      sessionMeta.sessionKind === 'gateway'
        ? `/api/sessions/transcript/gateway?key=${encodeURIComponent(sessionMeta.sessionKey || sessionMeta.sessionId)}&limit=50`
        : `/api/sessions/transcript?kind=${encodeURIComponent(sessionMeta.sessionKind)}&id=${encodeURIComponent(sessionMeta.sessionId)}&limit=40`

    apiFetch<{ messages?: SessionTranscriptMessage[] }>(url)
      .then((data) => {
        if (cancelled) return
        setTranscriptKey(transcriptScope)
        setSessionTranscript(Array.isArray(data?.messages) ? data.messages : [])
      })
      .catch((err) => {
        if (cancelled) return
        setSessionTranscript([])
        // apiFetch throws ApiError on non-2xx (the original parsed the error
        // body and surfaced `payload.error`). Recover that server message from
        // ApiError.payload when present, otherwise keep the original fallback.
        setSessionTranscriptError(extractApiErrorMessage(err, 'Failed to load transcript'))
      })
      .finally(() => {
        if (!cancelled) setSessionTranscriptLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedSession, sessionReloadNonce, transcriptScope])

  const refreshSessionTranscript = useCallback(() => {
    setSessionReloadNonce((v) => v + 1)
  }, [])

  const handleSaveSessionPreferences = useCallback(async (payload: {
    prefKey: string
    displayName?: string
    colorTag?: string
  }) => {
    const version = generation.current
    const body = {
      key: payload.prefKey,
      name: payload.displayName || null,
      color: payload.colorTag || null,
    }

    try {
      await apiFetch('/api/chat/session-prefs', {
        method: 'PATCH',
        body: JSON.stringify(body),
      })
    } catch (err) {
      // Preserve the original surfaced message: the pre-migration code parsed
      // the error body and threw `data.error || 'Failed to save session
      // preferences'`. Re-throw a plain Error so the caller's `err.message`
      // handling is unchanged.
      throw new Error(extractApiErrorMessage(err, 'Failed to save session preferences'))
    }

    if (!activeConversation || generation.current !== version) return
    setConversations(
      conversations.map((conv) => {
        if (conv.id !== activeConversation || !conv.session) return conv
        return {
          ...conv,
          name: payload.displayName || conv.name,
          session: {
            ...conv.session,
            displayName: payload.displayName || conv.session.displayName,
            colorTag: payload.colorTag || undefined,
          },
        }
      })
    )
  }, [activeConversation, conversations, setConversations])

  return (
    <div className={`flex h-full flex-col bg-card ${focusMode ? 'fixed inset-0 z-50' : ''}`}>
      {/* Header */}
      <div className={`glass-strong flex h-12 shrink-0 items-center justify-between border-b border-border px-4 ${focusMode ? 'h-10' : ''}`}>
        <div className="flex items-center gap-3">
          {/* Back button on mobile when in chat view */}
          {isMobile && !showConversations && (
            <Button
              aria-label="Back to conversations"
              onClick={handleBackToList}
              variant="ghost"
              size="icon-xs"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10 12L6 8l4-4" />
              </svg>
            </Button>
          )}
          <div className="flex items-center gap-2">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="text-primary">
              <path d="M14 10c0 .37-.1.7-.28 1-.53.87-2.2 3-5.72 3-4.42 0-6-3-6-4V4a2 2 0 012-2h8a2 2 0 012 2v6z" />
              <path d="M6 7h.01M10 7h.01" />
            </svg>
            <span className="text-sm font-semibold text-foreground">Agent Chat</span>
          </div>
          <span className="hidden text-xs text-muted-foreground sm:inline">
            {agents.filter(a => a.status === 'busy' || a.status === 'idle').length} online
          </span>
        </div>

        <div className="flex items-center gap-1">
          {/* Focus mode toggle */}
          <Button
            onClick={() => setFocusMode(f => !f)}
            variant="ghost"
            size="icon-xs"
            className="hidden md:flex"
            title={focusMode ? 'Exit focus mode' : 'Focus mode'}
          >
            {focusMode ? (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M4 14h8M4 2h8M2 4v8M14 4v8" />
              </svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M2 2h4M10 2h4M2 14h4M10 14h4M2 2v4M14 2v4M2 14v-4M14 14v-4" />
              </svg>
            )}
          </Button>

          {/* Toggle conversations sidebar (desktop) */}
          <Button
            onClick={() => setShowConversations(!showConversations)}
            variant="ghost"
            size="icon-xs"
            className="hidden md:flex"
            title={showConversations ? 'Hide conversations' : 'Show conversations'}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M2 4h12M2 8h12M2 12h12" />
            </svg>
          </Button>

          {isOverlay && onClose && (
            <Button
              onClick={onClose}
              variant="ghost"
              size="icon-xs"
              title="Close chat (Esc)"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <path d="M4 4l8 8M12 4l-8 8" />
              </svg>
            </Button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="flex flex-1 overflow-hidden">
        {/* Conversations sidebar */}
        {showConversations && !focusMode && (
          <div className={`${isMobile ? 'w-full' : 'w-56 border-r border-border'} shrink-0`}>
            <ConversationList agents={agents} onNewConversation={handleNewConversation} />
          </div>
        )}

        {/* Message area */}
        {(!isMobile || !showConversations) && (
          <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
            {/* Conversation header */}
            {activeConversation && splitPanes.length === 0 && (
              <div className="bg-surface-1 flex shrink-0 items-center gap-2 border-b border-border/50 px-4 py-2">
                <AgentAvatar
                  name={(selectedConversation?.name || activeConversation).replace('agent_', '')}
                  size="sm"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">
                    {(selectedConversation?.name || activeConversation).replace('agent_', '')}
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    {getConversationStatus(agents, activeConversation)}
                  </div>
                </div>
                {/* Split pane button for sessions */}
                {selectedConversation?.source === 'session' && selectedConversation.session && (
                  <button
                    type="button"
                    onClick={() => {
                      const s = selectedConversation.session!
                      addSplitPane(s.sessionId, s.sessionKind, selectedConversation.name)
                    }}
                    className="text-[10px] px-2 py-1 rounded border border-border/50 text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors"
                    title="Open in split view"
                  >
                    <svg className="w-3.5 h-3.5 inline-block mr-1" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1">
                      <rect x="1" y="2" width="6" height="12" rx="1" />
                      <rect x="9" y="2" width="6" height="12" rx="1" />
                    </svg>
                    Split
                  </button>
                )}
              </div>
            )}

            {/* Split pane mode */}
            {splitPanes.length > 0 && (
              <div className="flex-1 min-h-0 flex flex-col">
                <div className="flex items-center justify-between px-3 py-1 border-b border-border/50 bg-surface-1 shrink-0">
                  <span className="text-[10px] text-muted-foreground/60">{splitPanes.length} pane{splitPanes.length !== 1 ? 's' : ''}</span>
                  <div className="flex items-center gap-1.5">
                    {selectedConversation?.source === 'session' && selectedConversation.session && (
                      <button
                        type="button"
                        onClick={() => {
                          const s = selectedConversation.session!
                          addSplitPane(s.sessionId, s.sessionKind, selectedConversation.name)
                        }}
                        disabled={splitPanes.length >= 4}
                        className="text-[10px] px-1.5 py-0.5 rounded text-muted-foreground hover:text-foreground disabled:opacity-30 transition-colors"
                      >
                        + Add
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={clearSplitPanes}
                      className="text-[10px] px-1.5 py-0.5 rounded text-muted-foreground hover:text-red-400 transition-colors"
                    >
                      Close all
                    </button>
                  </div>
                </div>
                <SplitPaneLayout
                  panes={splitPanes.map((p) => ({
                    id: p.id,
                    sessionId: p.sessionId,
                    sessionKind: p.sessionKind as SplitPane['sessionKind'],
                    sessionName: p.sessionName,
                    isActive: conversations.find((c) => c.session?.sessionId === p.sessionId)?.session?.active,
                  }))}
                  onRemovePane={removeSplitPane}
                  onSwitchToTranscript={(sessionId) => {
                    const conv = conversations.find((c) => c.session?.sessionId === sessionId)
                    if (conv) {
                      setActiveConversation(conv.id)
                      clearSplitPanes()
                    }
                  }}
                />
              </div>
            )}

            {/* Single session / chat view */}
            {splitPanes.length === 0 && (
              <>
                {selectedConversation?.source === 'session' && selectedConversation.session ? (
                  <SessionConversationView
                    key={JSON.stringify([activeConversation,selectedSession?.sessionKey,selectedSession?.sessionId])}
                    book={book}
                    session={selectedConversation.session}
                    messages={transcriptKey===transcriptScope?sessionTranscript:[]}
                    loading={sessionTranscriptLoading}
                    error={sessionTranscriptError}
                    onRefreshTranscript={refreshSessionTranscript}
                    onSavePreferences={handleSaveSessionPreferences}
                  />
                ) : (
                  <>
                    {hasEarlier && <button className="p-2 text-sm" onClick={() => void loadMessages(true)}>Earlier messages</button>}
                    <div className="flex flex-wrap gap-2 text-xs p-2" role="status">{sync} {!online && '· Live updates offline. Polling history.'}
                      <button onClick={()=>void loadMessages()}>Refresh history</button>
                    </div>
                    {loaded===activeConversation && <MessageList />}
                    {nonce && !isGenerating && <div role="status" className="p-2 text-sm">Send unconfirmed. Refresh history before sending again.
                      <button className="p-2" onClick={()=>{book.update(draftKey,{nonce:undefined});setDeliveryNotice('Sending again may duplicate the original.')}}>Edit as new message</button>
                    </div>}
                    {deliveryNotice && <p role="status" className="p-2 text-sm">{deliveryNotice}</p>}
                    <ChatIndicators notifications={notifications} />
                    <label className="p-2 text-sm [overflow-wrap:anywhere]">
                      <input type="checkbox" checked={!!forwardTo} disabled={!!nonce || (!destination && !forwardTo)} onChange={e=>setForwardTo(e.target.checked?destination:'')}/>
                      {' '}Forward to OpenClaw · {changedRoute?'Destination changed. Uncheck to review.':forwardTo?target+' · '+binding:'Local inbox only'+(target?' · '+target:'')}
                    </label>
                    <ChatInput key={draftKey} book={book} draftKey={draftKey}
                      onSend={handleSend}
                      onAbort={handleAbort}
                      disabled={!canSendMessage || changedRoute}
                      agents={agents.map(a => ({ name: a.name, role: a.role }))}
                      isGenerating={isGenerating}
                    />
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function SessionConversationView({
  book,
  session,
  messages,
  loading,
  error,
  onRefreshTranscript,
  onSavePreferences,
}: {
  book:DraftBook
  session: NonNullable<Conversation['session']>
  messages: SessionTranscriptMessage[]
  loading: boolean
  error: string | null
  onRefreshTranscript: () => void
  onSavePreferences: (payload: { prefKey: string; displayName?: string; colorTag?: string }) => Promise<void>
}) {
  const isGatewaySession = session.sessionKind === 'gateway'
  const unavailable = session.sessionKind === 'hermes' ? 'Hermes transcript only. Continue in Hermes.' :
    isGatewaySession && !session.sessionKey ? 'Transcript only. The gateway session has no bound key.' : null
  const isPtyCapableKind = session.sessionKind === 'claude-code' || session.sessionKind === 'codex-cli'
  const [viewMode, setViewMode] = useState<'terminal' | 'transcript'>('transcript')
  const prevSessionIdRef = useRef(session.sessionId)
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null)
  const sessionDraft = JSON.stringify(['session', session.sessionKind, session.sessionKey, session.sessionId])
  const { text: continuePrompt, nonce: attempt } = useDraft(book, sessionDraft)
  const [continueBusy, setContinueBusy] = useState(false)
  const [continueError, setContinueError] = useState<string | null>(null)
  const [nameDraft, setNameDraft] = useState(session.displayName || '')
  const [colorDraft, setColorDraft] = useState(session.colorTag || '')
  const [prefBusy, setPrefBusy] = useState(false)
  const [prefError, setPrefError] = useState<string | null>(null)
  const hasPrefChanges =
    nameDraft.trim() !== (session.displayName || '').trim() ||
    colorDraft !== (session.colorTag || '')

  // Only reset view mode when switching to a different session
  useEffect(() => {
    if (prevSessionIdRef.current !== session.sessionId) {
      prevSessionIdRef.current = session.sessionId
      setViewMode('transcript')
    }
  }, [session.sessionId])

  useEffect(() => {
    setNameDraft(session.displayName || '')
    setColorDraft(session.colorTag || '')
    setPrefError(null)
    setContinueError(null)
  }, [session.prefKey, session.displayName, session.colorTag])

  useEffect(() => {
    const container = transcriptScrollRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
  }, [messages, loading])

  const agentName = session.agent || session.sessionId.split(':')[1] || 'unknown'
  const [check, setCheck] = useState(0)
  useEffect(() => {
    if (!isGatewaySession || !attempt || continueBusy) return
    let live = true
    const conversation = encodeURIComponent('agent_' + agentName)
    apiFetch<{ receipt?: number }>(
      `/api/chat/messages?conversation_id=${conversation}&limit=1&nonce=${attempt}`,
    )
      .then(({ receipt }) => {
        if (!live || !receipt || book.get(sessionDraft).nonce !== attempt) return
        book.resolve(sessionDraft, attempt)
        setContinueError('Saved as message #' + receipt + '. Check transcript for delivery.')
      })
      .catch(() => {
        if (live) setContinueError('Receipt unavailable. Check again.')
      })
    return () => {
      live = false
    }
  }, [book, sessionDraft, agentName, isGatewaySession, attempt, continueBusy, check])

  const handleContinueSession = async () => {
    const prompt = continuePrompt.trim()
    if (unavailable || !prompt || continueBusy || book.get(sessionDraft).nonce) return
    const sendId = crypto.randomUUID()
    book.update(sessionDraft, { nonce: sendId })

    setContinueBusy(true)
    setContinueError(null)
    try {
      if (isGatewaySession) {
        // Gateway sessions: forward message to the agent via chat messages API
        let data: {
          forward?: { attempted?: boolean; delivered?: boolean; reason?: string }
          message?: { metadata?: { forwardInfo?: { attempted?: boolean; delivered?: boolean; reason?: string } } }
        }
        try {
          data = await apiFetch('/api/chat/messages', {
            method: 'POST',
            body: JSON.stringify({
              from: 'human',
              to: agentName,
              nonce:sendId,
              content: prompt,
              conversation_id: `agent_${agentName}`,
              message_type: 'text',
              forward: true,
              sessionKey: session.sessionKey || undefined,
            }),
          })
        } catch (err) {
          // apiFetch throws on non-2xx; surface the server's `error` body (or
          // the original fallback) just like the pre-migration `throw`.
          throw new Error(extractApiErrorMessage(err, 'Failed to send message'))
        }
        const fwd = data?.forward || data?.message?.metadata?.forwardInfo
        if (fwd?.attempted && !fwd?.delivered) {
          setContinueError(`Message saved but not delivered: ${fwd.reason || 'unknown'}`)
        }
        book.resolve(sessionDraft,sendId)
        onRefreshTranscript()
      } else {
        // Debug logs retained (commented) for future troubleshooting of the
        // /chat → MC → host claude session pipeline.
        // console.log('[DEBUG chat] sending continue request', { kind: session.sessionKind, id: session.sessionId, promptLength: prompt.length })
        let data: { reply?: unknown }
        try {
          data = await apiFetch('/api/sessions/continue', {
            method: 'POST',
            body: JSON.stringify({
              kind: session.sessionKind,
              id: session.sessionId,
              prompt,
            }),
          })
        } catch (err) {
          // apiFetch throws on non-2xx; surface the server's `error` body (or
          // the original fallback) just like the pre-migration `throw`.
          throw new Error(extractApiErrorMessage(err, 'Failed to continue session'))
        }
        void data
        book.resolve(sessionDraft,sendId)
        // The reply from `data.reply` is intentionally not surfaced inline here:
        // claude has already written both the user prompt and the assistant
        // reply to the host session jsonl, and onRefreshTranscript() pulls them
        // into the transcript so the message stream stays in one place.
        onRefreshTranscript()
      }
    } catch (err) {
      setContinueError(err instanceof Error ? err.message : 'Failed to continue session')
    } finally {
      setContinueBusy(false)
    }
  }

  const handleSavePrefs = async () => {
    if (!session.prefKey || prefBusy) return
    setPrefBusy(true)
    setPrefError(null)
    try {
      await onSavePreferences({
        prefKey: session.prefKey,
        displayName: nameDraft.trim() || undefined,
        colorTag: colorDraft || undefined,
      })
    } catch (err) {
      setPrefError(err instanceof Error ? err.message : 'Failed to save preferences')
    } finally {
      setPrefBusy(false)
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Compact session info bar */}
      <div className="border-b border-border/50 px-4 py-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          {!isGatewaySession && (
            <SessionKindAvatar
              kind={session.sessionKind}
              fallback={getSessionKindLabel(session.sessionKind).slice(0, 1)}
              sizeClassName="w-5 h-5"
            />
          )}
          <span className={`rounded-full px-2 py-0.5 text-[10px] ${session.active ? 'bg-green-500/20 text-green-300' : 'bg-muted text-muted-foreground'}`}>
            {session.active ? 'active' : 'idle'}
          </span>
          <span className="font-mono-tight">{getSessionKindLabel(session.sessionKind)}</span>
          {session.model && <span className="text-muted-foreground/60">{session.model}</span>}
          {session.tokens && <span className="text-muted-foreground/60">{session.tokens}</span>}
          {session.workingDir && <span className="hidden truncate text-muted-foreground/50 sm:inline max-w-[200px]">{session.workingDir}</span>}
          {session.age && <span className="text-muted-foreground/40">{session.age} ago</span>}

          {/* Terminal/Transcript toggle for PTY-capable sessions */}
          {isPtyCapableKind && (
            <div className="ml-auto flex rounded-md border border-border/50 overflow-hidden">
              <button
                type="button"
                onClick={() => setViewMode('terminal')}
                className={`px-2 py-0.5 text-[10px] font-medium transition-colors ${
                  viewMode === 'terminal' ? 'bg-secondary text-foreground' : 'text-muted-foreground/60 hover:text-muted-foreground'
                }`}
              >
                Terminal
              </button>
              <button
                type="button"
                onClick={() => setViewMode('transcript')}
                className={`px-2 py-0.5 text-[10px] font-medium transition-colors border-l border-border/50 ${
                  viewMode === 'transcript' ? 'bg-secondary text-foreground' : 'text-muted-foreground/60 hover:text-muted-foreground'
                }`}
              >
                Transcript
              </button>
            </div>
          )}
        </div>

        {/* Collapsible settings */}
        {!isGatewaySession && (
          <details className="mt-2">
            <summary className="cursor-pointer select-none text-[10px] uppercase tracking-wider text-muted-foreground/60 hover:text-muted-foreground/80">
              Settings
            </summary>
            <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_120px_auto]">
              <input
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="Rename session"
                maxLength={80}
                className="h-7 rounded border border-border/60 bg-surface-1 px-2 text-xs text-foreground placeholder:text-muted-foreground/50 focus:outline-hidden focus:ring-1 focus:ring-primary/30"
              />
              <select
                value={colorDraft}
                onChange={(e) => setColorDraft(e.target.value)}
                className="h-7 rounded border border-border/60 bg-surface-1 px-2 text-xs text-foreground focus:outline-hidden focus:ring-1 focus:ring-primary/30"
              >
                <option value="">No color</option>
                <option value="slate">Slate</option>
                <option value="blue">Blue</option>
                <option value="green">Green</option>
                <option value="amber">Amber</option>
                <option value="red">Red</option>
                <option value="purple">Purple</option>
                <option value="pink">Pink</option>
                <option value="teal">Teal</option>
              </select>
              <Button
                onClick={handleSavePrefs}
                size="sm"
                variant="outline"
                disabled={prefBusy || !session.prefKey || !hasPrefChanges}
                className="h-7 px-3 text-xs"
              >
                {prefBusy ? 'Saving...' : 'Save'}
              </Button>
            </div>
            {prefError && <div className="mt-2 text-xs text-red-400">{prefError}</div>}
          </details>
        )}
      </div>

      {/* Terminal view (xterm.js PTY) */}
      {isPtyCapableKind && viewMode === 'terminal' && (
        <div className="flex-1 min-h-0">
          <TerminalView
            sessionId={session.sessionId}
            sessionKind={session.sessionKind}
            mode="readonly"
            onError={() => setViewMode('transcript')}
          />
        </div>
      )}

      {/* Transcript view */}
      {(!isPtyCapableKind || viewMode === 'transcript') && (
        <div ref={transcriptScrollRef} className="flex-1 overflow-y-auto font-mono-tight py-2">
          {loading && (
            <div className="space-y-2 px-4">
              <div className="h-4 w-3/4 animate-pulse rounded bg-surface-1/60" />
              <div className="h-4 w-1/2 animate-pulse rounded bg-surface-1/60" />
              <div className="h-4 w-2/3 animate-pulse rounded bg-surface-1/60" />
              <div className="text-xs text-muted-foreground/50">Loading transcript...</div>
            </div>
          )}
          {!loading && error && (
            <div className="px-4 text-xs text-red-400">{error}</div>
          )}
          {!loading && !error && messages.length === 0 && (
            <div className="px-4 text-xs text-muted-foreground">
              {isGatewaySession ? 'No messages loaded for this gateway session.' : 'No transcript snippets found for this session.'}
            </div>
          )}
          {!loading && !error && messages.length > 0 && (
            <div className="space-y-0">
              {messages.map((msg, idx) => (
                <SessionMessage
                  key={`${msg.timestamp || 'no-ts'}-${idx}`}
                  message={msg}
                  showTimestamp={shouldShowTimestamp(msg, messages[idx - 1])}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {unavailable ? <p className="p-3 text-sm text-muted-foreground">{unavailable}</p> : (<>
      <p className="px-4 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">
        Continue {getSessionKindLabel(session.sessionKind)} · {session.displayName || session.agent || session.sessionId} · {session.model || 'Inherited model'} · Same session and effort
      </p>
      {/* Continue session input — reply is appended to the transcript above
          via onRefreshTranscript(); only show transient errors here so the
          input row stays anchored to the bottom regardless of reply size. */}
      <div className="border-t border-border/50 px-4 py-2">
        {attempt && !continueBusy && <p role="status">Send unconfirmed.
          <button className="p-2" onClick={()=>{setCheck(c=>c+1);onRefreshTranscript()}}>Check transcript</button>
          <button className="p-2" onClick={()=>{book.update(sessionDraft,{nonce:undefined});setContinueError('Sending again may duplicate the original.')}}>Edit as new message</button>
        </p>}
        {continueError && <div className="mb-1 text-xs text-red-400">{continueError}</div>}
        <div className="flex items-center gap-2">
          <span className={`font-mono-tight text-xs ${isGatewaySession ? 'text-cyan-400/60' : 'text-green-400/60'}`}>{isGatewaySession ? '>' : '$'}</span>
          <input
            value={continuePrompt}
            disabled={!!attempt}
            onChange={(e) => book.update(sessionDraft,{text:e.target.value})}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void handleContinueSession()
              }
            }}
            placeholder={isGatewaySession ? 'Send message to this agent session...' : 'Send prompt to this local session...'}
            className="h-7 flex-1 rounded border border-border/40 bg-surface-1 px-2 font-mono-tight text-xs text-foreground placeholder:text-muted-foreground/40 focus:outline-hidden focus:ring-1 focus:ring-primary/30"
          />
          <Button
            onClick={handleContinueSession}
            size="sm"
            variant="ghost"
            disabled={!!attempt || continueBusy || !continuePrompt.trim()}
            className="h-7 px-3 text-xs"
          >
            {continueBusy ? '...' : 'Send'}
          </Button>
        </div>
      </div>
      </>)}
    </div>
  )
}

/** Inline toast indicators for compaction and model fallback events */
function ChatIndicators({ notifications }: { notifications: Array<{ id: number; type: string; title: string; message: string; created_at: number }> }) {
  const TOAST_DURATION_MS = 8000
  const now = Math.floor(Date.now() / 1000)

  // Show recent compaction/fallback notifications as inline toasts
  const recentToasts = notifications.filter(n => {
    const age = now - n.created_at
    if (age > TOAST_DURATION_MS / 1000) return false
    return n.title === 'Context Compaction' || n.title === 'Model Fallback'
  }).slice(0, 3)

  if (recentToasts.length === 0) return null

  return (
    <div className="flex flex-col gap-1 px-4 py-1 shrink-0">
      {recentToasts.map(toast => {
        const isCompaction = toast.title === 'Context Compaction'
        const isFallback = toast.title === 'Model Fallback'
        return (
          <div
            key={toast.id}
            className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-[11px] animate-in fade-in slide-in-from-bottom-1 ${
              isCompaction
                ? 'bg-blue-500/10 text-blue-300 border border-blue-500/20'
                : isFallback
                ? 'bg-amber-500/10 text-amber-300 border border-amber-500/20'
                : 'bg-surface-1 text-muted-foreground border border-border/30'
            }`}
          >
            <span className="font-medium">{toast.title}</span>
            <span className="text-current/70 truncate">{toast.message}</span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Recover the server-provided error message from an apiFetch failure.
 *
 * The pre-migration code parsed the JSON error body and surfaced
 * `payload.error` (falling back to a static message). apiFetch now throws an
 * ApiError on non-2xx and stashes the parsed body in `payload` (for 403/5xx),
 * so we reproduce the original `payload.error || fallback` precedence here.
 */
function extractApiErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const payload = err.payload
    if (
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as { error: unknown }).error === 'string' &&
      (payload as { error: string }).error.trim()
    ) {
      return (payload as { error: string }).error
    }
    return fallback
  }
  return err instanceof Error ? err.message : fallback
}

function AgentAvatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' }) {
  const colors: Record<string, string> = {
    coordinator: 'bg-purple-500/20 text-purple-400',
    aegis: 'bg-red-500/20 text-red-400',
    research: 'bg-green-500/20 text-green-400',
    ops: 'bg-orange-500/20 text-orange-400',
    reviewer: 'bg-teal-500/20 text-teal-400',
    content: 'bg-indigo-500/20 text-indigo-400',
    human: 'bg-primary/20 text-primary',
  }

  const colorClass = colors[name.toLowerCase()] || 'bg-muted text-muted-foreground'
  const sizeClass = size === 'sm' ? 'w-6 h-6 text-[10px]' : 'w-8 h-8 text-xs'

  return (
    <div className={`${sizeClass} ${colorClass} flex shrink-0 items-center justify-center rounded-full font-bold`}>
      {name.charAt(0).toUpperCase()}
    </div>
  )
}

function getConversationStatus(agents: Array<{ name: string; status: string }>, conversationId: string): string {
  if (conversationId.startsWith('session:')) {
    if (conversationId.includes('claude-code')) return 'Local Claude session'
    if (conversationId.includes('codex-cli')) return 'Local Codex session'
    if (conversationId.includes('hermes')) return 'Local Hermes session'
    if (conversationId.includes('opencode')) return 'Local OpenCode session'
    return 'Gateway session'
  }
  const name = conversationId.replace('agent_', '')
  const agent = agents.find(a => a.name.toLowerCase() === name.toLowerCase())
  if (!agent) return 'Unknown'
  return agent.status === 'idle' || agent.status === 'busy' ? 'Online' : 'Offline'
}

'use client'
import '@/components/chat/thread-inbox.css'
import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { ChatWorkspace } from '@/components/chat/chat-workspace'
import { DraftBook } from '@/components/chat/chat-drafts'
import { ThreadInbox } from '@/components/chat/thread-inbox'
import { useMissionControl } from '@/store'

export function ChatPagePanel() {
  const { currentUser } = useMissionControl()
  if (!currentUser) return null
  return (
    <ScopedPanel key={JSON.stringify([currentUser.tenant_id, currentUser.workspace_id, currentUser.id])} />
  )
}

function ScopedPanel() {
  const { activeConversation, currentUser, activeProject } = useMissionControl()
  const params = useSearchParams()
  const thread = Number(params.get('thread'))
  const turn = Number(params.get('turn'))
  const link = [thread, turn].every((n) => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER)
    ? { thread, turn }
    : undefined
  const [consumed, setConsumed] = useState<string>()
  const [book] = useState(() => new DraftBook())
  const [view, setView] = useState({ key: params.toString(), sessions: !link && !!activeConversation })
  const sessions = currentUser?.role === 'viewer' || (view.key === params.toString() && view.sessions)
  const setSessions = (next: boolean) => setView({ key: params.toString(), sessions: next })
  return (
    <div className="flex h-[calc(100dvh-8rem)] min-h-64 min-w-0 flex-col overflow-hidden bg-card">
      {sessions ? (
        <>
          <button
            className="self-start px-3 py-2 text-sm hover:bg-secondary"
            onClick={() => setSessions(false)}
          >
            ← Threads
          </button>
          <div className="min-h-0 flex-1">
            <ChatWorkspace book={book} mode="embedded" />
          </div>
        </>
      ) : (
        <ThreadInbox
          key={params.toString()}
          link={consumed === params.toString() ? undefined : link}
          consumeLink={() => setConsumed(params.toString())}
          project={activeProject ?? undefined}
          book={book}
          sessions={() => setSessions(true)}
        />
      )}
    </div>
  )
}

'use client'
import { useState } from 'react'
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
  const { activeConversation, currentUser } = useMissionControl()
  const [book] = useState(() => new DraftBook())
  const [sessions, setSessions] = useState(!!activeConversation || currentUser?.role === 'viewer')
  return (
    <div className="m-2 flex h-[calc(100dvh-9rem)] min-h-64 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card md:m-4">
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
        <ThreadInbox book={book} sessions={() => setSessions(true)} />
      )}
    </div>
  )
}

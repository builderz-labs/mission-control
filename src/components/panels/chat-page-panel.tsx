'use client'
import { useState } from 'react'
import { ChatWorkspace } from '@/components/chat/chat-workspace'
import { ThreadInbox } from '@/components/chat/thread-inbox'
import { useMissionControl } from '@/store'

export function ChatPagePanel() {
  const { activeConversation, currentUser } = useMissionControl()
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
            <ChatWorkspace mode="embedded" />
          </div>
        </>
      ) : (
        <ThreadInbox key={currentUser?.id} sessions={() => setSessions(true)} />
      )}
    </div>
  )
}

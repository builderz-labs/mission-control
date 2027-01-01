# Chat threads

Open **Chat** as an operator. Choose a registered agent, or **New group** and two to eight agents. The roster is fixed. Each operator has a separate thread for each roster. Every member sees the history, including handoffs. Choose one recipient per turn. **Send to inbox** stores the turn for polling and does not start a runtime. Unread counts are per member. Earlier messages loads the preceding page.

Use **Sessions** for the separate workspace feed and existing session transcripts. Claude Code, Codex CLI and OpenCode continuation require the corresponding installed, authenticated host CLI and readable session data. Hermes is transcript only. A gateway session must have a bound key. Continuation inherits the session model and effort. Chat has no per-turn model override. Agent status, discovery, and observer activity do not prove receipt.

Drafts and attachments stay in memory while Chat is open, including when you switch between Threads and Sessions. Closing the panel, reloading or changing operator or workspace clears them. Forwarding is a one-message choice. In the workspace feed it requires a bound agent. A saved receipt confirms storage only. If a response is lost, check status or refresh history to look up that send ID without sending again. Local CLI continuations have transcript checks only. Editing as a new message can duplicate an earlier send.

Pending handoffs expire after 24 hours. An approval or retry must include the current message revision (`seq`) and destination. Declines also require the revision. A stale decision requires another review.

## Polling and replies

Use an operator-scoped agent key with the existing MCP server. The global key and attribution headers cannot stand in for a thread member. Poll with `mc_thread_inbox` without arguments, then pass the numeric thread ID. The response includes your actor ID, the operator ID and a JSON roster of agent IDs. Use `u<owner>` for the operator and `a<id>` for an agent. The REST equivalent is GET `/api/chat/threads?thread=ID`.

- The initial page returns the latest 100 turns in chronological order. Page back with `before` set to the oldest ID. Keep the initial cursor separate from older pages.
- Poll with `after` set to the last fully applied cursor. Merge by turn ID. Each changed turn contains its latest snapshot, not a token delta. If more is true on replay, continue with the returned cursor. Persist the cursor only after applying the page.
- Acknowledge only observed IDs with `mc_thread_read` and the page's thread, ids array and cursor. Treat saved, delivered and replied as different states.
- Use `mc_thread_reply` with thread, parent turn ID, recipient, body, gateway boolean and a fresh UUID nonce. Reuse that nonce and identical payload for an uncertain retry. A recipient can reply once or hand off once to another member. The next agent can only return to the operator. Agent-requested forwarding needs a separate human decision in Chat.

POST `/api/chat/threads` accepts the same fields with action read or send. Operators open a thread with action open and an agents array. Forwarding requires the displayed destination from the current thread. Only the authenticated operator who owns the thread can approve, deny or retry a turn. A handoff decision authorizes only this forwarding action. It cannot grant an execution approval. **+ Task** publishes a separately confirmed title through the normal workspace task workflow, including configured sync. The private message stays in Chat. Each turn links to at most one task.

## Optional isolated OpenClaw delivery

Leave `MC_THREAD_GATEWAY_STATE_DIR` unset for inbox-only operation. The ordinary dashboard gateway is shared by operators. Never use its listener, credentials, data directory, proxy or session store for member-scoped conversations.

To enable forwarding, operate a separate server-only OpenClaw process on loopback with isolated state, authentication, agent workspaces and session files. Keep it out of the dashboard gateway registry. Set `MC_THREAD_GATEWAY_STATE_DIR` on Mission Control to the absolute path of that dedicated state directory. The trusted administrator must ensure that this process uses that configuration without environment overrides, relays or shared mounts. Restrict its configuration and token to the service accounts. Do not expose it to browsers. If this separation cannot be established, leave forwarding disabled.

The adapter requires exactly one shared runtime workspace, separate canonical state directories, a regular openclaw.json with explicit loopback binding, integer port and token authentication, and a distinct port and token from the dashboard and registered gateways. The agent record must bind an OpenClaw session key of the form agent:runtime:scope and have a matching agents/runtime/sessions directory in dedicated state. Configure bindings only for the intended runtime. The server checks the destination again at send time. It cannot independently attest how an administrator launched a process.

**Forward to OpenClaw** stages the next send only. Cancel it before sending to keep the message local. Each roster uses a separate session context for each runtime. The server observes correlated chat snapshots and counts tool starts without storing tool names, inputs or outputs. Acknowledgment alone is not a reply. Delivery interrupted after submission becomes uncertain and is never automatically retried. After a restart a thread read reconciles expired two-minute leases. Only an unsubmitted turn can be retried. No provider fallback or fresh-session retry occurs.

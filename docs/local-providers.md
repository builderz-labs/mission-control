# Local providers and browser access

Open **Runtimes** at `/local-providers` on an existing Mission Control HTTPS host. Admins can inspect registered agent counts, workspace tasks awaiting owner review and the host’s runtime capabilities. Counts reflect saved runtime types, not live processes. A signed-in browser can request the status of one task. The page cannot submit work, change agent settings or approve execution.

## Enable one host and account

Leave these variables unset to keep the feature off. Set them in the Mission Control service environment only on a host you administer.

| Variable | Example | Meaning |
| --- | --- | --- |
| `MC_LOCAL_PROVIDER_ORIGIN` | `https://control.example.org` | Exact public HTTPS origin without a trailing slash |
| `MC_LOCAL_PROVIDER_WORKSPACE` | `1` | Authorized shared workspace ID. Strict workspaces cannot access host data |
| `MC_LOCAL_PROVIDER_HOST` | `studio-mac` | Stable, nonsecret execution host label |
| `MC_LOCAL_PROVIDER_ACCOUNT` | `studio-cli` | Nonsecret label for the service user’s default CLI profile |
| `MC_LOCAL_CLAUDE_BIN` | `/opt/tools/claude` | Optional trusted absolute Claude Code executable |
| `MC_LOCAL_CODEX_BIN` | `/opt/tools/codex` | Optional trusted absolute Codex executable |
| `MC_LOCAL_OPENCODE_BIN` | `/opt/tools/opencode` | Optional path for an executable presence check |
| `MC_LOCAL_HERMES_BIN` | `/opt/tools/hermes` | Optional path for an executable presence check |
| `MC_LOCAL_OPENCLAW_BIN` | `/opt/tools/openclaw` | Optional CLI path. Gateway connectivity remains unknown |
| `MC_LOCAL_OPENCLAW_MODELS` | `anthropic/claude-sonnet-4-6` | Comma-separated gateway model IDs approved by the host operator |
| `MC_LOCAL_PROVIDER_MODELS` | `example-model,team/model` | Comma-separated local endpoint model IDs without the routing prefix |
| `LOCAL_LLM_ENDPOINT` | `http://127.0.0.1:1234/v1` | Existing scheduler endpoint. Only an explicit loopback endpoint qualifies for a local preview |

Use a distinct host and account label for each installation. The label describes the operator’s configuration. It does not verify the provider identity. Keep the executable, its parent directories and service PATH under trusted control. Use the same CLI installation and default home as the scheduler. Custom profile overrides and credential environment variables are excluded from the probe. Rotate the account label and revoke grants before switching profiles.

Keep the existing HTTPS ingress. It must preserve the public Host, overwrite forwarded protocol headers and prevent direct access to an insecure backend. Clients need the secure Mission Control session cookie and same-origin browser requests. An API key alone cannot pair. This feature adds no listener, relay or background service.

## Check a route

Choose **Scan host**. The host checks executable access and runs only the configured status commands, `claude auth status --json` and `codex login status`. Standard streams are discarded. The CLI manages its own login. A timeout or missing configuration leaves the evidence unknown. Set `MC_DISABLE_RUNTIME_SCAN=1` to block status checks.

A successful status check establishes local sign-in only. Provider availability, model entitlement and execution approval remain separate. No model request is sent. Select a model and, when supported, an effort. Preview rechecks the host and account and rejects unsupported combinations. There is no automatic substitute.

| Choice | What the preview checks |
| --- | --- |
| Claude Code | CLI login and an Anthropic catalog model on the Claude runtime |
| Codex | CLI login, a pinned Codex model and explicit supported effort |
| OpenCode | Executable presence only. Its adapter inspects sessions |
| Hermes | Executable presence only. Its adapter provisions profiles |
| OpenClaw | An operator-listed model on the gateway route. A bound session still owns its model and effort |
| Local models | An operator-listed model on the direct route with a loopback endpoint. The scheduler uses the custom runtime and the `local/` prefix |

Codex, gateway and local model previews require the routing contract from #1079. Model names come from the catalog or operator lists. The connector never asks a remote service which models are available. Each operator list accepts up to 64 distinct IDs. Do not put credentials in model IDs or labels.

A preview never changes a pending approval. Use the existing agent settings and approval process for actual work. Changing providers can lose prior conversation context. If delivery is unconfirmed, reconcile the original attempt before authorizing more work.

## Pair a browser

1. Sign in on the receiving browser with the least privileged account suitable for the workspace. Enter the task number and choose **Request access**.
2. In a separate browser, a different workspace admin opens the page and refreshes the host state. Check the requesting username and task. Compare the code over a trusted channel and confirm the exact task within five minutes.
3. Refresh the receiving browser. Access lasts one hour and covers the task number, status and update time. The page never returns prompts, results or provider credentials.
4. Either the receiving browser or a workspace admin can revoke the grant. After a lost response, refresh and check whether the grant remains before acting again. Signing out deletes the session-bound grant. Revoking a grant leaves the user’s existing Mission Control role and independently approved work unchanged.

The grant binds to the authenticated browser session. It does not attest physical hardware or restrict other APIs already available to the signed-in user. A deployment with only one admin can pair a separate viewer account. An admin cannot confirm their own request from another session.

## Reconnect safely

Closing the viewer does not stop jobs owned by the host. A sleeping or shut-down host may stop work. A lost connection alone cannot distinguish sleep from network failure. The page marks the previous snapshot stale on disconnect or after a minute. Refresh, reconnect or return to the tab to read a fresh snapshot. No mutation is queued or retried.

A task status is evidence of the latest task state. Claude session identifiers can span attempts and one-shot Codex supplies no immutable run ID. CLI execution stays unconfirmed. Check the original scheduler or approval record before deciding whether another attempt is appropriate.

## Synthetic checks

Run `pnpm exec vitest run src/lib/local-providers/local-providers.test.ts src/app/local-providers/page.test.tsx --maxWorkers=1`. The tests use in-memory SQLite, test sessions, synthetic probes and a mocked browser transport. They exercise migration reruns, scope, confirmation, revocation, expiry, lost responses and 20 viewer reopen cycles.

For mobile QA, use a disposable offline fixture at 320 by 480 pixels. Tab to the task field, reduce the viewport height to 250 pixels, enter a task number, Tab to the request button and press Enter. Verify one request, visible focus, no horizontal overflow and a readable code. A resized viewport approximates an on-screen keyboard. It cannot verify a physical phone or a real provider.

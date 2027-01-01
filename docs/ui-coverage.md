# Mission Control UI coverage

## What to fix first

1. **Keep navigation reachable.** The original rail left invisible groups in the Tab order and capped open groups at 500px. The Gateway heading sent operators to an unregistered path. The mobile sheet lacked a focus boundary and a close action. This slice addresses all four. The mobile bar now occupies layout space so taller labels do not cover the last row.
2. **Keep the next action clear.** At 320px and twice the normal text size, the language list originally extended offscreen during testing. The header menus now fit the viewport and scroll to the active option. The command palette keeps typing focus while moving the selection. Closing it invalidates stale results.
3. **Protect in-progress work.** Next, test blocked task transitions, failed comments, agent creation and approvals with keyboard and touch. Check retained drafts, clear status and an explicit recovery action before polishing low-frequency panels.
4. **Distinguish unavailable data from an empty list.** The log viewer catches load failures in the client logger. Command search now keeps local commands available and offers retry if lookup fails. The log viewer still needs a visible failure state. Confirm freshness when reconnecting.

## Coverage matrix

The inventory follows `src/app/[[...panel]]/page.tsx`, its 33 switch cases, `src/components/layout/nav-rail.tsx`, and the standalone app pages. **Fixture** means the shared components ran in a local browser with synthetic dependencies. **Source** means the state or panel was identified in code. The last column lists follow-up tests, including states that might still need implementation. Priority 1 covers common work and consequential actions, 2 covers regular diagnostics and configuration, and 3 covers occasional tools.

For every data panel, check initial load, populated, truly empty, filtered empty, stale or disconnected, denied, error and retry where applicable. For mutations check pending, success, failure, cancellation, retained input and repeated activation. For each dialog check focus entry, Tab order, Escape, return focus and last action at 320px and 200% text. Use synthetic data only.

| Priority | Route or layer | Evidence | States and next checks |
|---|---|---|---|
| 1 | Desktop rail and mobile More | Fixture | Expanded, icon rail, collapsed groups, Gateway children, active item, long plugin label, bottom bar and sheet. Check browser history, translated labels and short, wide screens. |
| 1 | Header and command palette | Fixture | Local or gateway, reconnect, scoped project, unread count, clock and live status. Check lookup failure separately from no matches. |
| 1 | Language, theme and context | Fixture | Open, selected, first and last, typeahead, Tab, dismissal. Check locale reload, account changes, organization creation errors, project switch and logout in integration. |
| 1 | Boot, panel loader, error boundary | Fixture for panel loader | Check pending steps, ready, reduced motion, exception with long message and retry. |
| 1 | Onboarding and access | Source | Welcome, interface, optional gateway link, credentials, security scan, dismiss and resume. Test Essential to Full, gateway-required and role restrictions. |
| 1 | `/setup` | Source | Initial status, existing installation, admin form, invalid credentials, creating, failed step, retry and redirect. |
| 1 | `/login` | Source | Password and optional Google flow, environment checks, pending, failure and next destination. |
| 1 | `/`, `/overview` | Source | Empty launchpad, onboarding checklist, quick actions, briefing, metrics, fleet, agent communications, sessions, task flow and pipeline, activity timeline, event stream, gateway, runtime and system health, GitHub signal, maintenance and security audit. Check widget ordering and partial outages. |
| 1 | `/tasks` | Source | Project scope, board columns, drag and keyboard alternative, blocked status, create, edit, detail, comments, mentions, broadcast, quality review, session transcript, spawn and sync. Task owner to verify each transition. |
| 1 | Project manager and execution approval overlays | Source | Create and switch project, pending request, expiry, allow or deny, repeated actions and nested return focus. |
| 1 | `/agents` | Source | Squad, create wizard, quick spawn, detail, delete confirmation, local AGENTS.md. Check overview, files, tools, models, channels, cron, SOUL, memory, tasks, config and activity. Agent owner to check unsaved edits. |
| 1 | Agent orchestration | Source | Command, templates, pipelines and fleet. Check create, edit, dispatch, failure and run progress. The old agent-squad-panel is separate from the routed phase 3 view. |
| 1 | `/chat`, `/sessions`, chat overlay | Source | Sessions resolve to chat. Check conversations, history, focus mode, streaming, interrupted send, draft recovery and mobile keyboard. |
| 1 | `/logs` | Source | Level, source, session, search, tail, scroll pause and export. Preserve scroll position and explain missing sources. |
| 1 | `/settings` | Source | General, security, profiles, retention, chat, gateway, custom, runtimes and runtime setup dialog. Check dirty, saved, failed and reset states. |
| 1 | `/exec-approvals` | Source | All, pending and resolved, already handled or expired, local unavailability. |
| 1 | `/gateways`, `/gateway-config` | Source | Local control versus multi-gateway list, connecting, reconnecting, offline, config changes and validation. Local mode hides the group even though direct gateway control has a local view. |
| 2 | `/activity`, `/history`, live feed | Source | Shared feed, filters, live updates, long events, pause or reconnect and panel links. |
| 2 | `/notifications` | Source | Unread, read, cleared and destination links. Verify count against header. |
| 2 | `/cost-tracker`, `/tokens`, `/agent-costs` | Source | Incremental and cumulative, date range, session sort, model and task breakdown. Distinguish zero cost from missing pricing. |
| 2 | `/monitor`, `/nodes` | Source | System metrics, unavailable samples, instances and devices, local mode and stale status. |
| 2 | `/memory` | Source | Files, graph, health, pipeline and Hermes, search, daily or knowledge filter, create, edit, delete confirmation and dirty exit. |
| 2 | `/channels` | Source | Unconfigured, connected, unavailable locally and recovery. |
| 2 | `/cron` | Source | Enabled and disabled filters, add job dialog, edit, run history, schedule errors and next run. |
| 2 | `/webhooks`, `/alerts` | Source | Endpoint and rule editors, enabled, test, failed delivery, retry and removal. |
| 2 | `/github`, `/integrations` | Source | Unconfigured, linking, sync, open and closed issues, provider error and removal confirmation. |
| 2 | `/skills` | Source | Installed and registry sources, search, detail, install confirmation, progress and failure. |
| 2 | `/users`, `/audit`, `/security` | Source | Roles, user actions, audit filters, event details, time ranges, scan results, denied access and long tables. |
| 1 | `/super-admin` | Source | Tenants, jobs, events, provisioning, failure and decommission confirmation. Make scope unmistakable. |
| 3 | `/standup`, `/office` | Source | Current and historical standup, running filter, selected agent and flight deck dialogs. Provide a keyboard path through spatial views. |
| 3 | `/debug`, `/docs` | Source | Status, health, models, API call form and Scalar reference loading. Test code overflow without making service calls. |
| 2 | Catch-all and plugins | Source | Registered plugin, empty group, missing panel and dashboard fallback. Check aliases against active navigation. |
| 2 | Global notices | Source | Local mode, app update, OpenClaw update and doctor banners. Verify stacking, dismiss and failure at short heights. |

`/health` returns JSON. It and API handlers have no page UI. Essential mode exposes overview, agents, tasks, chat, activity, logs and settings. Test the other routes via the Full mode gate. In local mode, config, channels, nodes and execution approvals have a gateway-required state.

## Verification boundary

The synthetic fixture renders the rail, header, theme and language controls, panel loader and sample fields. The Settings heading is sample content. Store, navigation, network, image and translation adapters are isolated. Screenshots cover 1152 × 768 and 320 × 480 with coarse pointer emulation, plus a doubled root font. Real device behavior, the operating system select popup, screen readers, translated layouts, real sessions, full app routing and page workflows remain unverified.

Across the twelve theme definitions, full-opacity muted text has at least 4.95 to 1 contrast and the focus color at least 3.73 to 1 against background, card, secondary and muted tokens. These calculations exclude opacity modifiers, status palettes, imagery and custom panel backgrounds. Check those combinations separately during integration.

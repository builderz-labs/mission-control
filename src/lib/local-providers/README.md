# Host receipts

This module adds no browser launch path. Leave `MC_LOCAL_PROVIDER_RECEIPTS` unset by default. A deployment needs the existing host configuration, the reviewed scheduler, migration 061 for missions and Molly’s registration of `localProviderReceipts` as 068. Setting the flag to `1` alone does not wire the scheduler.

## Integration boundary

1. The scheduler resolves the adapter, authorizes the exact task, model and account, and obtains its normal dispatch claim. An assignment, wake, mission approval, provider preview or browser grant alone cannot authorize a start. Only Claude Code, Codex, OpenClaw and the local direct adapter have receipt support.
2. Immediately before the first irreversible send, call `reserveHostAttempt(db, attempt, authorizedAndReady)` outside any transaction. Supply the original stable decision ID and claim. The callback must synchronously recheck the trusted decision, route and current readiness under the database lock. Never read an approval from task metadata or generate a fresh decision on retry. For a gateway, check ownership again after handshake before sending the method frame.
3. A null result or exception means stop. Never fall through to another provider. Only a fresh ticket permits the already authorized scheduler to continue. No reservation is permission for an independent worker to run a command. Keep unrelated OSS scheduler paths unchanged.
4. Use `recordHostReceipt` only with evidence from that attempt. On restart use `reconcileHostReceipt` with the same host, tenant, workspace, task, agent, adapter, decision and claim. A timeout, missing response or stale wake does not prove failure. Leave uncertain work on hold. The scheduler owns operator holds and release. A terminal receipt never resumes a task.
5. The paired GET response includes only the matching receipt state and Unix time. Refresh reads state without retrying a decision or provider call. Revocation removes access on the next read. Deleting the task removes its grants and leaves the receipt for host reconciliation. No receipt is exported to cloud sync.

The module cannot stop a scheduler that omits its guard. The shared scheduler must independently enforce pauses, including tasks assigned by dependency wakes. Check this with synthetic transports before enabling the integration. A host reservation commits before the send, so interruption between those steps also requires manual reconciliation.

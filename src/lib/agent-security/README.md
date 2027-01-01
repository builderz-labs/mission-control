# Local report adapter

The server reads existing 0xNyk/agent-security results at `/agent-security`. It never runs a scanner. Leave `MC_AGENT_SECURITY_REPORT_DIR` unset to disable it. Use item 1000's Extensions registry and grant `security.reports.read` only to an approved workspace administrator.

Set the variable to an absolute, private directory outside the web root and repository. Use a trusted local producer under the server UID, trusted parent directories, directory mode 0700 and regular file mode 0600. Keep agent and repository writers out of this directory. Publish each completed snapshot by atomic rename as `<workspaceId>-<actorId>-<targetId>-<check>.json` (maximum 16 KiB). Assign a unique eight-digit public targetId to each exact revision or input, including its policy. Never reuse IDs. Enter this ID on the page to select reports. The producer must independently bind that identifier to the original report, record completion time in Unix milliseconds and omit incomplete, skipped, empty-input and failed scans. Remove superseded snapshots before changing targets. The UI shows historical summaries only. It cannot authenticate the producer or bind a report to a pending operation.

Example shape for `2-7-12345678-repository.json` with an illustrative timestamp

```json
{"version":1,"workspaceId":2,"actorId":7,"targetId":"12345678","check":"repository","checkedAt":1700000000000,"complete":true,"result":{"verdict":"REVIEW","critical":0,"high":0,"medium":1}}
```

Copy the JSON object or exact final summary line from agent-security v0.6.0 (718237c) into `result` using the example above. The reader projects only the following fields. Remove sensitive fields first.

| Check | Source and fields |
| --- | --- |
| repository, dependencies | Final vet-incoming JSON verdict, critical, high, medium for the repository or changed dependency candidate respectively |
| secrets | scan-repo summary string, e.g. `"CRITICAL 0 · MAJOR 1"` |
| content | scan-content summary string, e.g. `"CRITICAL 0 · HIGH 0 · MEDIUM 1"` |
| url | check-url JSON verdict and reasons, retaining only comma-separated reason codes without colon suffixes |
| presign | Offline check-solana-tx JSON verdict, simulation, not_checked (standard coverage labels only) and reasons retaining only rule id and verdict |

Never infer completion from an exit code alone. A zero exit can accompany warnings. Never include a URL, transaction, path, scanner log, credential or free text. Read failures, permission denial and snapshots older than 15 minutes all yield unavailable. Reload to refresh.

For counts with findings, the producer may add a top-level `categories` array of up to 32 codes from the original report. The vetting JSON alone contains no category breakdown. When supported by its companion findings, map installation scripts to `LIFECYCLE`, hooks to `HOOK`, workflows to `WORKFLOW`, configuration to `CONFIG`, wallet access to `WALLET` and MCP configuration to `MCP`. For secrets and content use the scanner's class names, such as `SECRET` or `INJECT`. Unknown codes display as “Other finding”. Omit the array when only aggregate counts are available.

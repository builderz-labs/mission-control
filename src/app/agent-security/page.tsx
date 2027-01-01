import { headers } from 'next/headers'
import { notFound } from 'next/navigation'
import { checks, readReport } from '@/lib/agent-security/reports'
import { sessionRevision } from '@/lib/session-revision'
import { browserSession } from '@/lib/browser-session'
import { getDatabase } from '@/lib/db'
import { authorizeExtension } from '@/lib/extensions'

export const metadata = { title: 'Agent security' }

export default async function AgentSecurityPage({ searchParams }: { searchParams: Promise<{ target?: string | string[] }> }) {
  const user = browserSession(await headers())
  if (!user || user.role !== 'admin' || user.is_approved !== 1) notFound()

  const { target } = await searchParams
  const targetId = typeof target === 'string' && /^[0-9]{8}$/.test(target) ? target : ''
  const scope = { workspaceId: user.workspace_id, actorId: user.id }
  const directory = process.env.MC_AGENT_SECURITY_REPORT_DIR
  const permitted = () => authorizeExtension(getDatabase(), scope, 'security.reports.read')

  return (
    <main data-session-revision={sessionRevision(user)} data-report-access={directory ? 'required' : undefined} className="h-full overflow-y-auto" tabIndex={0} aria-labelledby="security-title">
      <div className="mx-auto max-w-3xl flex flex-col items-start gap-6 px-4 py-8 sm:px-8">
        <a className="inline-flex min-h-11 items-center underline underline-offset-4" href="/">Mission Control</a>
        <header className="grid gap-2">
          <h1 id="security-title" className="text-2xl font-semibold">Agent security</h1>
          <p>Workspace {scope.workspaceId} · Your latest local reports</p>
          <p className="text-sm text-muted-foreground">
            These snapshots cannot confirm that a specific change or transaction is safe.
            Check the original report against your target before acting. This page runs no checks and grants no approvals.
          </p>
        </header>
        {!directory ? (
          <p>Local reports are off. Configure a private report directory and grant read access in Extensions to view them.</p>
        ) : (
          <>
            <form method="get" className="grid w-full gap-2">
              <label htmlFor="target">Target ID from the local report</label>
              <div className="flex flex-wrap gap-2">
                <input id="target" name="target" inputMode="numeric" pattern="[0-9]{8}" required maxLength={8}
                  defaultValue={targetId} aria-describedby="target-hint"
                  className="min-h-11 w-40 max-w-full rounded-md border border-border bg-background px-3" />
                <button className="min-h-11 rounded-md bg-primary px-4 text-primary-foreground">View reports</button>
              </div>
              <p id="target-hint" className="text-sm">Enter only the eight-digit public ID for this exact revision or input.</p>
              {target !== undefined && !targetId && <p role="alert">Invalid target ID. Enter eight digits.</p>}
            </form>
            {targetId && <section className="grid w-full gap-4">
              <h2 className="font-semibold">Reports for target {targetId}</h2>
              <dl className="w-full divide-y divide-border border-y border-border">
                {(Object.keys(checks) as Array<keyof typeof checks>).map(check => {
                  const report = readReport(directory, { ...scope, targetId }, check, permitted)
                  return (
                    <div key={check} className="grid gap-1 py-4 sm:grid-cols-2 sm:gap-4">
                      <dt className="font-medium">{checks[check]}</dt>
                      <dd className="grid gap-1 tabular-nums">
                        <p className={report && report.verdict !== 'No flags reported' ? 'font-bold' : undefined}>
                          {report?.verdict ?? 'Unavailable'}
                        </p>
                        {report?.details && <p className="text-sm">{report.details}</p>}
                        {report && (
                          <time className="block text-sm text-muted-foreground" dateTime={new Date(report.checkedAt).toISOString()}>
                            {new Date(report.checkedAt).toUTCString()}
                          </time>
                        )}
                      </dd>
                    </div>
                  )
                })}
              </dl>
              <p className="text-sm text-muted-foreground">
                Unavailable means access is restricted or a valid report from the past 15 minutes was missing at page load.
                Reload to check again.
              </p>
            </section>}
          </>
        )}
      </div>
    </main>
  )
}

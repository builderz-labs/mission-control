import { redirect } from 'next/navigation'
import { PilotError } from '@/lib/cloud-coordination/pilot'
import { reviewVersion } from './review-version'
import { pilot, snapshot } from './access'

const control = 'inline-flex min-h-11 items-center rounded-none border border-foreground px-4 py-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2'

export default async function CoordinationPilot({ searchParams }: {
  searchParams: Promise<{ retry?: string }>
}) {
  const { scope, review, revision } = await snapshot()
  const { admin, enabled, devices } = review
  const retry = (await searchParams).retry

  function button(label: string, command: object) {
    async function submit() {
      'use server'
      try {
        await pilot(command, scope)
      } catch (error) {
        if (!(error instanceof PilotError)) throw error
        redirect('/coordination-pilot?retry=1')
      }
      redirect('/coordination-pilot')
    }
    return <form action={submit}><button className={control}>{label}</button></form>
  }

  return (
    <main data-session-revision={revision} data-review={reviewVersion(review)} className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl flex flex-col gap-6 break-words p-4 sm:p-8">
        <header className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold">Host coordination pilot</h1>
          <p>Tenant {review.tenant} · Workspace {review.workspace} · {enabled ? 'Enabled' : 'Suspended'}</p>
          <p>Use one dedicated account per device. Jobs run only on customer hosts.
            This page sends synthetic outcomes. Use a separate account for samples.</p>
          <p>Snapshot at {new Date(review.asOf).toISOString()}</p>
        </header>
        {retry && <p role="alert">Change declined. Check the current grant and cursor before trying again.</p>}
        <div className="flex flex-wrap gap-3">
          {admin && button(enabled ? 'Suspend sync' : 'Enable sync', { action: 'policy', enabled: !enabled })}
          {enabled && !devices.some(d => d.mine) && button('Request access for this browser', { action: 'request' })}
          <form action="/coordination-pilot" method="get"><button className={control}>Refresh status</button></form>
          <a className={control} href="/coordination-pilot/review" download>Export current review (JSON)</a>
        </div>
        <section aria-labelledby="devices">
          <h2 id="devices" className="text-xl font-semibold">{admin ? 'Workspace devices' : 'Your device'}</h2>
          {!devices.length && <p className="mt-2">No devices enrolled.</p>}
          {devices.map(d => (
            <article key={d.id} className="mt-4 flex flex-col gap-2 border-t pt-4">
              <h3 className="font-semibold">Device {d.id}{d.mine ? ' (this browser)' : ''} · {d.state}</h3>
              <p>User {d.owner} · Cursor {d.cursor} · Last outcome {d.events.at(-1)?.outcome ?? 'unknown'}</p>
              <p>Last sync {d.contact === null ? 'never' : new Date(d.contact).toISOString()}</p>
              <div className="flex flex-wrap gap-3">
                {admin && d.state === 'Pending' && button('Approve device ' + d.id, { action: 'approve', device: d.id, generation: d.generation })}
                {d.mine && enabled && d.approved !== null && d.revoked === null && <>
                  {button('Reconnect or check in', { action: 'sync', device: d.id, events: [] })}
                  {d.cursor < 1000 && button('Sync sample success', {
                    action: 'sync', device: d.id, events: [{ seq: d.cursor + 1, outcome: 'succeeded' }],
                  })}
                  {button('Go offline', { action: 'disconnect', device: d.id })}
                </>}
                {admin && d.revoked === null && button('Revoke device ' + d.id, { action: 'revoke', device: d.id })}
              </div>
            </article>
          ))}
        </section>
        <p>Refresh to check for stale devices after one minute and offline devices after five.
          Suspension preserves grants. Revocation is permanent for that account in this workspace.</p>
      </div>
    </main>
  )
}

import Link from 'next/link'
import { randomUUID } from 'node:crypto'
import { headers } from 'next/headers'
import { notFound, redirect } from 'next/navigation'
import { sessionRevision } from '@/lib/session-revision'
import { browserSession } from '@/lib/browser-session'
import { getDatabase } from '@/lib/db'
import { authorizeExtension } from '@/lib/extensions'
import { approvePreview, previewHistory, reviewPreview, sellerOffer, terms } from '@/lib/payments'

export const dynamic = 'force-dynamic'

async function access() {
  if (process.env.MC_PAYMENTS_PREVIEW !== '1') notFound()
  const user = browserSession(await headers())
  if (!user || user.role !== 'admin' || user.is_approved !== 1) notFound()
  const scope = { actorId: user.id, workspaceId: user.workspace_id }
  const db = getDatabase()
  if (!authorizeExtension(db, scope, 'payments.preview')) notFound()
  return { db, scope, revision: sessionRevision(user) }
}

const notices = new Map([
  ['expired', 'The offer expired. Review the new request below.'],
  ['limit', 'This workspace has reached its lifetime preview limit.'],
  ['duplicate', 'Already reserved. Check the original request below.'],
  ['conflict', 'Request details changed. Check the original reservation.'],
  ['uncertain', 'Settlement is uncertain. Check the evidence before delivery.'],
  ['unchanged', 'No change. Missing or inconclusive evidence keeps the reservation open.'],
  ['unavailable', 'This request is unavailable.'],
])

function finish(result: string) {
  redirect(notices.has(result) ? '/payments?notice=' + result : '/payments')
}

const button = 'min-h-11 border border-foreground px-4 py-2 font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-4'

export default async function Payments({ searchParams }: { searchParams: Promise<{ notice?: string }> }) {
  const { db, scope, revision } = await access()
  const rows = previewHistory(db, scope)
  const offer = sellerOffer(scope, randomUUID())
  const notice = notices.get((await searchParams).notice ?? '')

  async function approve(data: FormData) {
    'use server'
    const current = await access()
    if (current.scope.actorId !== offer.actorId || current.scope.workspaceId !== offer.workspaceId) notFound()
    finish(approvePreview(current.db, current.scope, offer, data.get('lost') === 'yes'))
  }

  return (
    <main data-session-revision={revision} className="h-full overflow-y-auto [overflow-wrap:anywhere]">
      <div className="mx-auto max-w-3xl flex flex-col gap-8 px-4 py-8 sm:px-8">
        <header className="flex flex-col gap-2">
          <Link className="underline" href="/" prefetch={false}>Mission Control</Link>
          <h1 className="text-2xl font-semibold">Payments preview</h1>
          <p>Offline x402 v2 simulation on Solana devnet. No funds move and no agent can run.</p>
          <p>Each approval reserves 0.25 USDC. The workspace limit is 1 USDC for all time, including uncertain requests.</p>
        </header>
        {notice && <p role="status" className="border-l-2 pl-3">{notice}</p>}
        <section className="flex flex-col gap-3 border-y py-6">
          <h2 className="text-lg font-semibold">Seller offer · Sample report</h2>
          <p>GET {offer.required.resource.url}</p>
          <p>Request <code>{offer.request}</code></p>
          <p>Recipient <code>{terms.payTo}</code></p>
          <p>Network <code>{terms.network}</code></p>
          <p>USDC mint <code>{terms.asset}</code></p>
          <form action={approve} className="flex flex-col gap-3">
            <label className="flex min-h-11 items-center gap-3">
              <input type="checkbox" name="lost" value="yes" />
              Simulate a lost response to test manual reconciliation
            </label>
            <button className={button}>Approve 0.25 USDC as buyer</button>
            <p className="text-sm">Offer expires at {new Date(offer.expires).toISOString()}.</p>
          </form>
        </section>
        <section className="flex flex-col gap-4">
          <h2 className="text-lg font-semibold">Your requests</h2>
          {!rows.length && <p>No approvals yet.</p>}
          {rows.map(({ binding, request, confirmed_at, reference, delivered_at, reconciled_by }) => {
            const action = confirmed_at ? 'fulfill' : 'reconcile'
            async function review() {
              'use server'
              const current = await access()
              finish(reviewPreview(current.db, current.scope, binding, action))
            }
            return (
              <article key={binding} className="flex flex-col gap-3 border-b pb-5">
                <h3 className="font-medium">0.25 USDC · {request}</h3>
                {confirmed_at ? (
                  <p>Settlement receipt · {reconciled_by ? 'Manually reconciled' : 'Finalized'} at {new Date(confirmed_at).toISOString()}<br /><code>{reference}</code></p>
                ) : <p>Uncertain. Funds remain reserved. Check the synthetic evidence without resubmitting.</p>}
                {delivered_at ? (
                  <p>Fulfillment receipt · Delivered at {new Date(delivered_at).toISOString()}<br />Sample report · 3 completed tasks</p>
                ) : (
                  <form action={review}>
                    <button className={button}>{confirmed_at ? 'Deliver sample as seller' : 'Reconcile settlement'}</button>
                  </form>
                )}
              </article>
            )
          })}
        </section>
      </div>
    </main>
  )
}

import { PilotAccessDenied } from '@/lib/cloud-coordination/pilot'
import { reviewVersion } from '../review-version'
import { snapshot } from '../access'

async function respond(head: boolean) {
  try {
    const { review } = await snapshot()
    const headers = {
      'X-MC-Review': reviewVersion(review),
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'attachment; filename="coordination-review.json"',
    }
    return head ? new Response(null, { headers }) : Response.json(review, { headers })
  } catch (error) {
    // Preserve Next's notFound handling and surface database failures as errors.
    if (!(error instanceof PilotAccessDenied)) throw error
    return new Response(null, { status: 403, headers: { 'Cache-Control': 'private, no-store' } })
  }
}

export async function GET() { return respond(false) }
export async function HEAD() { return respond(true) }

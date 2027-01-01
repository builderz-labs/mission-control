import { PilotError } from '@/lib/cloud-coordination/pilot'
import { pilot } from '../access'

// Only enrollment, check-in, receipts and disconnect. No admin commands.
export async function POST(request: Request) {
  if (process.env.MC_COORDINATION_PILOT !== '1') return new Response(null, { status: 404 })
  const origin = request.headers.get('origin')
  if ((origin && origin !== new URL(request.url).origin)
    || request.headers.get('content-type') !== 'application/json'
    || request.headers.get('x-mc-pilot') !== '1') return new Response(null, { status: 403 })
  const reader = request.body?.getReader()
  if (!reader) return new Response(null, { status: 400 })
  const bytes = new Uint8Array(4096)
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > bytes.length) {
      await reader.cancel()
      return new Response(null, { status: 413 })
    }
    bytes.set(value, size)
    size += value.length
  }
  try {
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)))
    if (!['request', 'sync', 'disconnect'].includes(input?.action)) return new Response(null, { status: 403 })
    const { result } = await pilot(input)
    return Response.json(result ?? { disconnected: true }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return new Response(null, { status: 400 })
    if (error instanceof PilotError) return Response.json({ error: error.message }, { status: 409 })
    throw error
  }
}

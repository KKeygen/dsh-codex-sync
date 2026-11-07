/** DSH 0.2.2 carrier-neutral Connection transport around the existing UI API. */
import { Readable } from 'node:stream'

export async function invokeLegacyHandler(handler, payload) {
  const path = String(payload?.path ?? '')
  const method = String(payload?.method ?? 'GET').toUpperCase()
  if (!path.startsWith('/dsh-codex-sync/') || !['GET', 'HEAD', 'POST'].includes(method)) throw new Error('Invalid Codex Sync request')
  const req = Readable.from([Buffer.from(typeof payload.body === 'string' ? payload.body : '')])
  req.method = method
  req.url = path
  const headers = {}
  let body = ''
  const res = { statusCode: 200, setHeader(k, v) { headers[k] = v }, end(value) { body = value ?? '' } }
  await handler(req, res)
  return { status: res.statusCode, headers, body }
}

export function registerConnectionApi(ctx, handler) {
  return ctx.connection.fetch.register({
    path: '/api/dsh-codex-sync/http', methods: ['POST'], requestBody: 'buffered',
    async fetch(request) {
      let rpcId = ''
      try {
        const message = await request.json()
        if (message?.type !== 'client-request' || typeof message.rpcId !== 'string' || message.method !== 'dsh-codex-sync/http') throw new Error('Invalid Codex Sync RPC envelope')
        rpcId = message.rpcId
        const value = await invokeLegacyHandler(handler, message.payload)
        return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
      } catch (error) {
        return Response.json({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'CODEX_SYNC_REQUEST_FAILED', message: String(error.message), details: {} } } })
      }
    },
  })
}

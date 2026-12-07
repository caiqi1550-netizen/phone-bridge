// qq-adapter.mjs — OneBot v11 <-> DSH local-wake bridge.
//
// Two directions, one process, no dependencies:
//   QQ -> DSH : OneBot HTTP-POST events arrive on POST /onebot; the sender's
//               QQ number is mapped to a DSH session id and forwarded to the
//               local wake bridge (POST /wake).
//   DSH -> QQ : the wake plugin POSTs assistant output to /say; it is mapped
//               back to the QQ number and sent with send_private_msg.
//
// Start:  node qq-adapter.mjs            (reads config.json next to this file)
//         node qq-adapter.mjs my.json

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = process.argv[2] ? path.resolve(process.argv[2]) : path.join(HERE, 'config.json')

const DEFAULTS = {
  listenPort: 47712,
  wakeUrl: 'http://127.0.0.1:47711/wake',
  onebotApi: 'http://127.0.0.1:3000',
  token: '',
  selfId: '',
  identities: [],
  notify: { start: false, reply: true, end: true, error: true },
  maxChars: 1200,
}

function loadConfig() {
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
  } catch (err) {
    console.error(`[adapter] cannot read ${CONFIG_PATH}: ${err.message}`)
    process.exit(1)
  }
  const config = { ...DEFAULTS, ...raw, notify: { ...DEFAULTS.notify, ...(raw.notify ?? {}) } }
  if (!Array.isArray(config.identities) || config.identities.length === 0) {
    console.error('[adapter] config.identities is empty: nobody can reach the agent')
  }
  return config
}

const config = loadConfig()
const stamp = () => new Date().toISOString()

// ---------------------------------------------------------------------------
// identity map
// ---------------------------------------------------------------------------

const byQq = new Map()
const bySession = new Map()
for (const id of config.identities) {
  if (!id?.qq || !id?.sessionId) continue
  byQq.set(String(id.qq), id)
  bySession.set(String(id.sessionId), id)
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function postJson(url, payload, timeoutMs = 15000) {
  return new Promise(resolve => {
    let target
    try { target = new URL(url) } catch (err) { return resolve({ ok: false, error: `bad url: ${err.message}` }) }
    const body = Buffer.from(JSON.stringify(payload))
    const req = http.request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: timeoutMs,
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = JSON.parse(text) } catch {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: parsed ?? text })
      })
    })
    req.on('error', err => resolve({ ok: false, error: err.message }))
    req.on('timeout', () => { req.destroy(new Error('timeout')); resolve({ ok: false, error: 'timeout' }) })
    req.end(body)
  })
}

function readJson(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (err) { reject(err) }
    })
    req.on('error', reject)
  })
}

function reply(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

// ---------------------------------------------------------------------------
// OneBot side
// ---------------------------------------------------------------------------

function onebotText(message) {
  if (typeof message === 'string') return message
  if (!Array.isArray(message)) return ''
  const parts = []
  for (const seg of message) {
    if (seg?.type === 'text' && typeof seg.data?.text === 'string') parts.push(seg.data.text)
    else if (seg?.type === 'image') parts.push('[图片]')
  }
  return parts.join('').trim()
}

async function onebotCall(action, params) {
  const url = `${config.onebotApi.replace(/\/$/, '')}/${action}`
  const payload = { ...params }
  if (config.token) payload.access_token = config.token
  return postJson(url, payload)
}

async function sendToQq(qq, text) {
  const clipped = text.length > config.maxChars ? `${text.slice(0, config.maxChars)}…` : text
  const result = await onebotCall('send_private_msg', { user_id: Number(qq) || qq, message: clipped })
  if (!result.ok) console.error(`[adapter] ${stamp()} send_private_msg to ${qq} failed: ${JSON.stringify(result).slice(0, 300)}`)
  return result
}

// ---------------------------------------------------------------------------
// inbound: QQ message -> /wake
// ---------------------------------------------------------------------------

async function handleOnebotEvent(event) {
  if (event?.post_type !== 'message') return { ignored: 'not a message event' }
  if (event.message_type !== 'private') return { ignored: 'not a private message' }
  if (config.selfId && String(event.user_id) === String(config.selfId)) return { ignored: 'self message' }

  const qq = String(event.user_id)
  const identity = byQq.get(qq)
  if (!identity) return { ignored: `unknown sender ${qq}` }

  const text = onebotText(event.message) || String(event.raw_message ?? '').trim()
  if (!text) return { ignored: 'empty message' }

  console.log(`[adapter] ${stamp()} ${identity.label ?? qq} -> ${identity.sessionId}: ${text.slice(0, 120)}`)
  const result = await postJson(config.wakeUrl, {
    sessionId: identity.sessionId,
    text,
    mode: 'followup',
  })
  if (!result.ok) {
    const detail = typeof result.body === 'object' ? JSON.stringify(result.body) : result.body
    await sendToQq(qq, `⚠️ 投递失败：${detail || result.error || result.status}`)
    return { ok: false, forward: result }
  }
  return { ok: true, forward: result.body }
}

// ---------------------------------------------------------------------------
// outbound: /say -> QQ
// ---------------------------------------------------------------------------

function renderOutbound(payload) {
  const mode = config.notify
  if (payload.kind === 'turn-start') return mode.start ? '⏳ 开工' : null
  if (payload.kind === 'reply') {
    if (!mode.reply) return null
    return payload.text
  }
  if (payload.kind === 'turn-end') {
    if (payload.status === 'error' || payload.status === 'failed') {
      return mode.error ? `❌ 这一轮出错：${payload.error ?? '未知原因'}` : null
    }
    if (!mode.end) return null
    const seconds = typeof payload.turn === 'number' ? '' : ''
    return `✅ 第 ${payload.turn ?? '?'} 轮结束${seconds}（${payload.status}）`
  }
  return null
}

async function handleSay(payload) {
  const identity = payload.sessionId ? bySession.get(String(payload.sessionId)) : undefined
  if (!identity) return { ok: false, error: `no identity bound to session ${payload.sessionId}` }
  const text = renderOutbound(payload)
  if (!text) return { ok: true, skipped: true }
  const sent = await sendToQq(identity.qq, text)
  return { ok: sent.ok, sent }
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${config.listenPort}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      return reply(res, 200, {
        ok: true,
        identities: config.identities.map(i => ({ label: i.label ?? null, qq: i.qq, sessionId: i.sessionId })),
        wakeUrl: config.wakeUrl,
        onebotApi: config.onebotApi,
      })
    }

    if (req.method === 'GET' && url.pathname === '/wake-status') {
      const target = new URL(config.wakeUrl)
      const result = await new Promise(resolve => {
        const r = http.request({ host: target.hostname, port: target.port, path: '/status', method: 'GET', timeout: 4000 }, rs => {
          const chunks = []
          rs.on('data', c => chunks.push(c))
          rs.on('end', () => resolve({ ok: true, status: rs.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
        })
        r.on('error', err => resolve({ ok: false, error: err.message }))
        r.on('timeout', () => { r.destroy(); resolve({ ok: false, error: 'timeout' }) })
        r.end()
      })
      return reply(res, 200, result)
    }

    if (req.method === 'POST' && url.pathname === '/onebot') {
      // OneBot pushes events to the same URL in HTTP-POST mode. Ack fast.
      let event = {}
      try { event = await readJson(req) } catch (err) { return reply(res, 400, { ok: false, error: `bad body: ${err.message}` }) }
      reply(res, 200, { ok: true })
      try {
        const outcome = await handleOnebotEvent(event)
        if (outcome.ignored) console.log(`[adapter] ${stamp()} ignore: ${outcome.ignored}`)
      } catch (err) {
        console.error(`[adapter] ${stamp()} inbound error: ${err.stack || err.message}`)
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/say') {
      let payload = {}
      try { payload = await readJson(req) } catch (err) { return reply(res, 400, { ok: false, error: `bad body: ${err.message}` }) }
      reply(res, 200, { ok: true })
      try {
        const outcome = await handleSay(payload)
        console.log(`[adapter] ${stamp()} outbound ${payload.kind} -> ${JSON.stringify(outcome).slice(0, 200)}`)
      } catch (err) {
        console.error(`[adapter] ${stamp()} outbound error: ${err.stack || err.message}`)
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/test-say') {
      // local smoke test: pretend the agent said something
      const payload = await readJson(req).catch(() => ({}))
      const outcome = await handleSay({ kind: 'reply', sessionId: payload.sessionId ?? config.identities[0]?.sessionId, text: payload.text ?? 'adapter online' })
      return reply(res, 200, { ok: true, outcome })
    }

    return reply(res, 404, { ok: false, error: 'not found', routes: ['GET /health', 'GET /wake-status', 'POST /onebot', 'POST /say', 'POST /test-say'] })
  })().catch(err => {
    console.error(`[adapter] ${stamp()} handler error: ${err.stack || err.message}`)
    try { reply(res, 500, { ok: false, error: err.message }) } catch {}
  })
})

server.listen(config.listenPort, '127.0.0.1', () => {
  console.log(`[adapter] ${stamp()} listening http://127.0.0.1:${config.listenPort}`)
  console.log(`[adapter] config ${CONFIG_PATH}`)
  console.log(`[adapter] identities: ${config.identities.map(i => `${i.label ?? '?'}=${i.qq}->${i.sessionId}`).join(', ') || '(none)'}`)
  console.log('[adapter] point your OneBot implementation HTTP POST report at /onebot')
})

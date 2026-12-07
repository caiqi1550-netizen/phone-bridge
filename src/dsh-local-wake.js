// dsh-local-wake — minimal in-process wake bridge for the DeepSeek Harness.
//
// Loaded as a normal DSH profile plugin. It opens an HTTP listener on
// 127.0.0.1:<port> and, on POST /wake, hands a user message to a live agent
// through the same primitive the GUI uses:
//
//   const agent = ctx.agents.get(sessionId)
//   agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
//
// Plain ESM, builtins only: no dependency on @deepseek-ai/* resolution.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

export const name = 'dsh-local-wake'
export const inject = ['agents']

const HOME = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '.', '.dsh')
const LOG = process.env.DSH_WAKE_LOG || path.join(HOME, 'wake.log')
const MAX_BODY = 1 << 20

function log(...parts) {
  const line = `[${new Date().toISOString()}] ` +
    parts.map(p => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
  try { fs.appendFileSync(LOG, line + '\n') } catch {}
}

let factoryPromise
function loadFactory() {
  factoryPromise ??= (async () => {
    const candidates = []
    const roots = []
    const install = process.env.DSH_INSTALL_DIR
    if (install) {
      // DSH_INSTALL_DIR points at the `@deepseek-ai/dsh` package itself in the
      // desktop app, and at the harness root elsewhere: try both shapes.
      roots.push(path.join(install, '..', 'dsh-llm', 'lib', 'index.js'))
      roots.push(path.join(install, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'))
      roots.push(path.join(install, 'node_modules', 'dsh-llm', 'lib', 'index.js'))
    }
    for (const r of roots) {
      try { if (fs.existsSync(r)) candidates.push(path.resolve(r)) } catch {}
    }
    if (candidates.length === 0 && roots.length > 0) candidates.push(path.resolve(roots[0]))
    candidates.push('@deepseek-ai/dsh-llm')
    for (const c of candidates) {
      try {
        const spec = path.isAbsolute(c) ? pathToFileURL(c).href : c
        const mod = await import(spec)
        if (typeof mod.createUserMessage === 'function') {
          log('factory: resolved', c)
          return mod.createUserMessage
        }
      } catch (err) {
        log('factory: miss', c, String(err && err.message || err).slice(0, 160))
      }
    }
    log('factory: falling back to hand-built user message')
    return null
  })()
  return factoryPromise
}

function handBuilt(text) {
  const block = Object.freeze({ type: 'text', text })
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([block]),
    source: Object.freeze({ kind: 'user' }),
  })
}

async function buildMessage(text) {
  const createUserMessage = await loadFactory()
  if (!createUserMessage) return handBuilt(text)
  try {
    return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  } catch (err) {
    log('factory: build failed, falling back', String(err && err.message || err).slice(0, 160))
    return handBuilt(text)
  }
}

function agentId(agent) {
  return agent?.id ?? agent?.sessionId ?? agent?.session?.id ?? null
}

function describe(agent) {
  let status = null
  try { status = agent?.status ?? null } catch {}
  return { id: agentId(agent), status }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// Assistant text only: reasoning blocks are the model's private scratchpad and
// must never reach the phone.
function extractText(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n').trim()
}

// Outbound: everything the agent actually says lands in a JSONL outbox and,
// when a sink is configured, is POSTed to it (the channel adapter endpoint).
function makeNotifier(config) {
  const outbox = config.outbox || path.join(HOME, 'wake-outbox.jsonl')
  const sink = config.sink || null
  return function notify(payload) {
    const line = JSON.stringify(payload)
    try {
      fs.appendFileSync(outbox, line + '\n')
    } catch (err) {
      log('outbox write failed', String(err && err.message || err))
    }
    if (!sink) return
    try {
      const body = Buffer.from(line)
      const req = http.request(sink, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': body.length },
        timeout: 3000,
      }, res => res.resume())
      req.on('error', err => log('sink failed', String(err && err.message || err)))
      req.on('timeout', () => req.destroy(new Error('sink timeout')))
      req.end(body)
    } catch (err) {
      log('sink dispatch failed', String(err && err.message || err))
    }
  }
}

function json(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function apply(ctx, config = {}) {
  const port = Number(config.port ?? 47711)
  const host = '127.0.0.1'
  const notify = makeNotifier(config)
  const announceStart = config.announceStart !== false
  const announceTools = config.announceTools === true

  // Outbound mirror: the same session event stream the GUI renders, filtered
  // down to what a person on a phone actually needs.
  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = session?.id ?? null
      const type = event?.type
      const data = event?.data ?? {}
      const at = new Date().toISOString()

      if (type === 'assistant/message') {
        const text = extractText(data.message)
        if (text) notify({ kind: 'reply', sessionId, turn: data.turn, step: data.step, text, at })
        return
      }
      if (type === 'turn/start') {
        if (announceStart) notify({ kind: 'turn-start', sessionId, turn: data.turn, text: '开工', at })
        return
      }
      if (type === 'turn/end') {
        const reason = data.reason ?? {}
        const error = reason.error?.message ?? reason.failure?.message ?? null
        notify({ kind: 'turn-end', sessionId, turn: data.turn, status: reason.kind ?? 'unknown', error, at })
        return
      }
      if (type === 'tool/call' && announceTools) {
        notify({ kind: 'tool', sessionId, turn: data.turn, name: data.name, at })
      }
    } catch (err) {
      log('event handler failed', String(err && err.message || err))
    }
  })

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', `http://${host}:${port}`)

      if (req.method === 'GET' && (url.pathname === '/status' || url.pathname === '/')) {
        const agents = ctx.agents.list().map(describe)
        return json(res, 200, { ok: true, pid: process.pid, plugin: name, agents })
      }

      if (req.method === 'POST' && url.pathname === '/wake') {
        let payload = {}
        try {
          const raw = await readBody(req)
          if (raw.trim()) payload = JSON.parse(raw)
        } catch (err) {
          return json(res, 400, { ok: false, error: `bad body: ${String(err && err.message || err)}` })
        }

        const text = typeof payload.text === 'string' ? payload.text : ''
        if (!text.trim()) return json(res, 400, { ok: false, error: 'text is required' })

        const live = ctx.agents.list()
        let agent = payload.sessionId ? ctx.agents.get(payload.sessionId) : undefined
        const how = agent ? 'by-session-id' : 'most-recent'
        if (!agent) agent = live[live.length - 1]
        if (!agent) return json(res, 404, { ok: false, error: 'no live agent', agents: [] })

        const message = await buildMessage(text)
        const mode = payload.mode === 'steer' ? 'steer' : payload.mode === 'inject' ? 'inject' : 'followup'
        agent[mode](message)

        const result = { ok: true, mode, how, agent: describe(agent), messageId: message.id, at: new Date().toISOString() }
        log('wake', result)
        return json(res, 200, result)
      }

      return json(res, 404, { ok: false, error: 'not found', routes: ['GET /status', 'POST /wake'] })
    })().catch(err => {
      log('handler error', String(err && err.stack || err))
      try { json(res, 500, { ok: false, error: String(err && err.message || err) }) } catch {}
    })
  })

  server.on('error', err => log('server error', String(err && err.message || err)))
  server.listen(port, host, () => log('listening', `http://${host}:${port}`, 'pid', process.pid))

  const dispose = () => {
    try { server.close() } catch {}
    log('closed', port)
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  else if (typeof ctx.on === 'function') ctx.on('dispose', dispose)
}

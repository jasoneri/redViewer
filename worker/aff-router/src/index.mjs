import {
  ExhaustedError,
  ValidationError,
  hit,
  pick,
  runtimePlatform,
  sendAlert,
  setStatus,
  summarize,
  switchTo,
  usableSecret,
  validatePlatform,
} from '../../../scripts/aff/engine.mjs'

const RUNTIME_KEY = 'aff:runtime'
const CORS = { 'Access-Control-Allow-Origin': '*' }
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|curl|wget|python-requests|headless/i

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...headers },
  })

function kv(env) {
  if (!env.AFF_KV) throw new HttpError(500, 'AFF_KV 未绑定')
  return env.AFF_KV
}

async function readJson(env, key) {
  const raw = await kv(env).get(key)
  if (raw === null) return null
  try {
    return JSON.parse(raw)
  } catch (e) {
    throw new HttpError(500, `KV ${key} JSON 损坏: ${e.message}`)
  }
}

async function loadPool(env, id) {
  if (!id) throw new HttpError(400, '缺少 platform')
  const p = await readJson(env, `pool:${id}`)
  if (!p) throw new HttpError(404, `平台 ${id} 未配置`)
  return p
}

async function savePool(env, p) {
  await kv(env).put(`pool:${p.id}`, JSON.stringify(p))
  const snapshot = (await readJson(env, RUNTIME_KEY)) ?? { version: 1, platforms: {} }
  snapshot.updatedAt = new Date().toISOString()
  snapshot.platforms[p.id] = runtimePlatform(p, true)
  await kv(env).put(RUNTIME_KEY, JSON.stringify(snapshot))
}

const readBody = (request) =>
  request.json().catch((e) => {
    throw new HttpError(400, `请求体不是合法 JSON: ${e.message}`)
  })

function authorize(request, env) {
  if (!usableSecret(env.ADMIN_TOKEN)) throw new HttpError(500, 'ADMIN_TOKEN 未配置或仍为占位符')
  if (request.headers.get('Authorization') !== `Bearer ${env.ADMIN_TOKEN}`) throw new HttpError(401, '未授权')
}

async function manageHit(request, env, fetchImpl) {
  const { platform, count = 1 } = await readBody(request)
  const p = await loadPool(env, platform)
  const hook = usableSecret(env.ALERT_WEBHOOK_URL) ? env.ALERT_WEBHOOK_URL : null
  const alert = async (events) => {
    if (!hook || !events.length) return undefined
    try {
      await sendAlert(fetchImpl, hook, { source: 'aff-router', platform, events })
    } catch (e) {
      console.error(e)
      return e.message
    }
  }
  let result
  try {
    result = hit(p, count)
  } catch (e) {
    if (!(e instanceof ExhaustedError)) throw e
    const webhookError = await alert([e.event])
    throw new HttpError(409, e.message, webhookError && { webhookError })
  }
  await savePool(env, p)
  const webhookError = await alert(result.events)
  const body = { platform: summarize(p), events: result.events }
  return webhookError ? json({ error: 'webhook 告警发送失败', webhookError, ...body }, 502) : json(body)
}

async function manageStatus(request, env) {
  const { platform, index, status, activeIndex } = await readBody(request)
  if (status === undefined && activeIndex === undefined) throw new HttpError(400, '需提供 status 或 activeIndex')
  const p = await loadPool(env, platform)
  if (status !== undefined) setStatus(p, index, status)
  if (activeIndex !== undefined) switchTo(p, activeIndex)
  await savePool(env, p)
  return json({ platform: summarize(p) })
}

async function manage(request, env, url, fetchImpl) {
  authorize(request, env)
  const route = `${request.method} ${url.pathname.slice('/api/manage/'.length)}`
  const id = url.searchParams.get('platform')
  if (route === 'GET pool') return json(await loadPool(env, id))
  if (route === 'POST pool') {
    if (!id) throw new HttpError(400, '缺少 platform')
    const p = validatePlatform({ ...(await readBody(request)), id })
    await savePool(env, p)
    return json({ platform: summarize(p) })
  }
  if (route === 'POST status') return manageStatus(request, env)
  if (route === 'POST hit') return manageHit(request, env, fetchImpl)
  throw new HttpError(404, `未知管理接口: ${route}`)
}

async function go(request, env, id) {
  const ua = request.headers.get('User-Agent')
  if (request.method === 'HEAD' || !ua || BOT_UA.test(ua)) {
    return new Response('Forbidden', { status: 403 })
  }
  if (request.method !== 'GET') throw new HttpError(405, '仅支持 GET')
  const p = await loadPool(env, id)
  const index = pick(p)
  if (index < 0) throw new HttpError(503, `平台 ${id} 暂无可用邀请链接`)
  const target = JSON.stringify(p.accounts[index].url).replace(/</g, '\\u003c')
  return new Response(`<!doctype html><meta charset="utf-8"><script>window.location.replace(${target})</script>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function decodeId(raw) {
  try {
    return decodeURIComponent(raw)
  } catch (e) {
    if (e instanceof URIError) throw new HttpError(400, `platform 编码非法: ${raw}`)
    throw e
  }
}

async function route(request, env, fetchImpl) {
  const url = new URL(request.url)
  const goId = /^\/go\/([^/]+)$/.exec(url.pathname)?.[1]
  if (goId) return go(request, env, decodeId(goId))
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      },
    })
  }
  if (url.pathname.startsWith('/api/manage/')) return manage(request, env, url, fetchImpl)
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/api/aff/config') {
    const snapshot = await readJson(env, RUNTIME_KEY)
    if (!snapshot) throw new HttpError(404, 'aff:runtime 尚未初始化')
    const { updatedAt, platforms } = snapshot
    const headers = { 'Content-Type': 'application/json; charset=utf-8', ...CORS, 'Cache-Control': 'public, max-age=60, s-maxage=300' }
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
    return json({ version: 1, updatedAt, platforms }, 200, { 'Cache-Control': 'public, max-age=60, s-maxage=300' })
  }
  throw new HttpError(404, 'Not Found')
}

export const createHandler = ({ fetchImpl = fetch } = {}) => ({
  async fetch(request, env) {
    let res
    try {
      res = await route(request, env, fetchImpl)
    } catch (e) {
      if (e instanceof HttpError) res = json({ error: e.message, ...e.extra }, e.status)
      else if (e instanceof ValidationError) res = json({ error: e.message }, 400)
      else {
        console.error(e)
        res = json({ error: e.message }, 500)
      }
    }
    return request.method === 'HEAD' ? new Response(null, { status: res.status, headers: res.headers }) : res
  },
})

export default createHandler()

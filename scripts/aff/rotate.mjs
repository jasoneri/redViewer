import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import {
  ExhaustedError,
  findPlatform,
  formatEvent,
  hit,
  sendAlert,
  summarize,
  switchTo,
  toRuntime,
  usableSecret,
  validateItems,
} from './engine.mjs'

export const DEFAULT_FILE = 'docs/.vitepress/shared/aff.js'

const REGION = /(\/\/ @aff-data-start[^\n]*\n)([\s\S]*?)(\r?\n[ \t]*\/\/ @aff-data-end)/
const DECL = /^\s*export const AFF_ITEMS\s*=\s*([\s\S]*?);?\s*$/

function toJs(v, pad = '') {
  if (Array.isArray(v)) return `[\n${v.map((x) => `${pad}  ${toJs(x, `${pad}  `)},\n`).join('')}${pad}]`
  if (v && typeof v === 'object') {
    const body = Object.entries(v)
      .filter(([, x]) => x !== undefined)
      .map(([k, x]) => `${pad}  ${/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${toJs(x, `${pad}  `)},\n`)
    return `{\n${body.join('')}${pad}}`
  }
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
  return String(v)
}

export function loadFile(file = DEFAULT_FILE) {
  const text = readFileSync(file, 'utf8')
  const decl = REGION.exec(text)?.[2].match(DECL)
  if (!decl) throw new Error(`${file}: 缺少 @aff-data-start/@aff-data-end 标记或 AFF_ITEMS 声明`)
  return { text, items: validateItems(new Function(`return (${decl[1]})`)()) }
}

export function saveFile(file, text, items) {
  if (!REGION.test(text)) throw new Error(`${file}: 缺少 @aff-data-start/@aff-data-end 标记，拒绝写回`)
  writeFileSync(
    file,
    text.replace(REGION, (_, head, __, tail) => {
      const body = `export const AFF_ITEMS = ${toJs(items)}`
      return `${head}${head.endsWith('\r\n') ? body.replace(/\n/g, '\r\n') : body}${tail}`
    }),
  )
}

export function status({ file } = {}) {
  return loadFile(file).items.map(summarize)
}

export async function hitCmd({
  file = DEFAULT_FILE,
  id,
  count = 1,
  dryRun = false,
  webhook = process.env.AFF_ALERT_WEBHOOK_URL,
  fetchImpl = fetch,
  log = console.log,
}) {
  const { text, items } = loadFile(file)
  const p = findPlatform(items, id)
  const hook = !dryRun && usableSecret(webhook) ? webhook : null
  const alert = (events) => sendAlert(fetchImpl, hook, { source: 'aff-rotate', platform: id, events })
  let result
  try {
    result = hit(p, count)
  } catch (e) {
    if (e instanceof ExhaustedError && hook) {
      await alert([e.event]).catch((we) => {
        throw new Error(`${e.message}；${we.message}`, { cause: we })
      })
    }
    throw e
  }
  const a = p.accounts[result.index]
  log(`${id} #${result.index} ${a.name} ${a.used}/${p.quota?.limit ?? '∞'}${dryRun ? ' (dry-run)' : ''}`)
  result.events.forEach((e) => log(formatEvent(e)))
  if (dryRun) return result.events
  saveFile(file, text, items)
  if (hook && result.events.length) await alert(result.events)
  return result.events
}

export function switchCmd({ file = DEFAULT_FILE, id, index }) {
  const { text, items } = loadFile(file)
  const p = findPlatform(items, id)
  switchTo(p, index)
  saveFile(file, text, items)
  return summarize(p)
}

export function exportRuntime({ file, includeUrls = false } = {}) {
  return toRuntime(loadFile(file).items, includeUrls)
}

export async function syncRemote({
  file,
  endpoint = process.env.AFF_WORKER_URL,
  token = process.env.AFF_ADMIN_TOKEN,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  if (!usableSecret(endpoint)) throw new Error('AFF_WORKER_URL / --endpoint 缺失或仍为占位符')
  if (!usableSecret(token)) throw new Error('AFF_ADMIN_TOKEN / --token 缺失或仍为占位符')
  for (const { id, quota, activeIndex, accounts } of loadFile(file).items) {
    const url = `${endpoint.replace(/\/+$/, '')}/api/manage/pool?platform=${encodeURIComponent(id)}`
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ quota, activeIndex, accounts }),
    })
    if (!res.ok) throw new Error(`sync-remote ${id} 失败: HTTP ${res.status} ${await res.text()}`)
    log(`synced ${id}`)
  }
}

async function main(argv) {
  const {
    values: o,
    positionals: [cmd, ...rest],
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      file: { type: 'string' },
      json: { type: 'boolean' },
      count: { type: 'string' },
      'dry-run': { type: 'boolean' },
      webhook: { type: 'string' },
      out: { type: 'string' },
      'include-urls': { type: 'boolean' },
      endpoint: { type: 'string' },
      token: { type: 'string' },
    },
  })
  const line = (s) =>
    `${s.id}\t#${s.activeIndex} ${s.account}\t${s.used}/${s.limit ?? '∞'}${s.nearLimit ? '\tnearLimit' : ''}${s.exhausted ? '\texhausted' : ''}`
  if (cmd === 'status') {
    const rows = status({ file: o.file })
    console.log(o.json ? JSON.stringify(rows, null, 2) : rows.map(line).join('\n'))
  } else if (cmd === 'hit') {
    await hitCmd({
      file: o.file,
      id: rest[0],
      count: o.count === undefined ? 1 : Number(o.count),
      dryRun: o['dry-run'],
      webhook: o.webhook,
    })
  } else if (cmd === 'switch') {
    console.log(line(switchCmd({ file: o.file, id: rest[0], index: Number(rest[1]) })))
  } else if (cmd === 'export-runtime') {
    const out = `${JSON.stringify(exportRuntime({ file: o.file, includeUrls: o['include-urls'] }), null, 2)}\n`
    if (o.out) writeFileSync(o.out, out)
    else process.stdout.write(out)
  } else if (cmd === 'sync-remote') {
    await syncRemote({ file: o.file, endpoint: o.endpoint, token: o.token })
  } else {
    throw new Error(`未知子命令: ${cmd}（可用: status | hit | switch | export-runtime | sync-remote）`)
  }
}

if (import.meta.main) await main(process.argv.slice(2))

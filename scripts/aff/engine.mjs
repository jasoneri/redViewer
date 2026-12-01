export const STATUSES = ['active', 'full', 'disabled']

export class ValidationError extends Error {}

export class ExhaustedError extends Error {
  constructor(platform) {
    super(`平台 ${platform} 已无可用账号（全部满额/停用），拒绝累加`)
    this.event = { type: 'alert', platform }
  }
}

export const usableSecret = (v) => typeof v === 'string' && v !== '' && !v.includes('{{')

export function isSafeUrl(url) {
  if (typeof url !== 'string' || url.includes('{{') || !URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1'].includes(hostname))
}

export function validatePlatform(p) {
  const fail = (msg) => {
    throw new ValidationError(`平台 ${p?.id ?? '?'}: ${msg}`)
  }
  if (!p || typeof p !== 'object' || Array.isArray(p)) fail('必须是对象')
  if (typeof p.id !== 'string' || !p.id) fail('id 缺失')
  const limit = p.quota?.limit ?? null
  if (limit !== null && !(Number.isFinite(limit) && limit > 0)) fail('quota.limit 须为 null 或正数')
  const ratio = p.quota?.warnRatio
  if (ratio !== undefined && !(ratio > 0 && ratio <= 1)) fail('quota.warnRatio 须在 (0, 1]')
  if (!Array.isArray(p.accounts) || !p.accounts.length) fail('accounts 须为非空数组')
  if (!Number.isInteger(p.activeIndex) || !p.accounts[p.activeIndex]) fail('activeIndex 越界')
  p.accounts.forEach((a, i) => {
    if (!a || typeof a.name !== 'string' || !a.name) fail(`accounts[${i}].name 缺失`)
    if (!(Number.isFinite(a.used) && a.used >= 0)) fail(`accounts[${i}].used 须为非负有限数`)
    if (a.status !== undefined && !STATUSES.includes(a.status)) fail(`accounts[${i}].status 非法: ${a.status}`)
    if (!isSafeUrl(a.url)) fail(`accounts[${i}].url 非法或为占位符`)
  })
  return p
}

export function validateItems(items) {
  if (!Array.isArray(items)) throw new ValidationError('AFF_ITEMS 须为数组')
  items.forEach(validatePlatform)
  const ids = items.map((p) => p.id)
  const dup = ids.find((id, i) => ids.indexOf(id) !== i)
  if (dup) throw new ValidationError(`平台 id 重复: ${dup}`)
  return items
}

export function findPlatform(items, id) {
  const p = items.find((x) => x.id === id)
  if (!p) throw new ValidationError(`未知平台: ${id}`)
  return p
}

const limitOf = (p) => p.quota?.limit ?? null

export function isAvailable(p, a) {
  const limit = limitOf(p)
  return (a.status ?? 'active') === 'active' && isSafeUrl(a.url) && (limit === null || a.used < limit)
}

export function pick(p) {
  return isAvailable(p, p.accounts[p.activeIndex])
    ? p.activeIndex
    : p.accounts.findIndex((a) => isAvailable(p, a))
}

const isNearLimit = (p, a) => {
  const limit = limitOf(p)
  return limit !== null && a.used < limit && a.used / limit >= (p.quota.warnRatio ?? 0.8)
}

export function summarize(p) {
  const index = pick(p)
  const a = p.accounts[index] ?? p.accounts[p.activeIndex]
  return {
    id: p.id,
    activeIndex: index < 0 ? p.activeIndex : index,
    account: a.name,
    used: a.used,
    limit: limitOf(p),
    nearLimit: index >= 0 && isNearLimit(p, a),
    exhausted: index < 0,
  }
}

export function hit(p, count = 1) {
  if (!Number.isInteger(count) || count < 1) throw new ValidationError(`count 须为正整数: ${count}`)
  const index = pick(p)
  if (index < 0) throw new ExhaustedError(p.id)
  const a = p.accounts[index]
  const limit = limitOf(p)
  p.activeIndex = index
  a.used += count
  const base = { platform: p.id, account: a.name, used: a.used, limit }
  if (limit === null || a.used < limit) {
    return { index, events: isNearLimit(p, a) ? [{ type: 'warn', ...base }] : [] }
  }
  a.status = 'full'
  const next = pick(p)
  if (next < 0) return { index, events: [{ type: 'alert', ...base }] }
  p.activeIndex = next
  return { index, events: [{ type: 'circuit-breaker', ...base, from: index, to: next, toAccount: p.accounts[next].name }] }
}

export function switchTo(p, index) {
  const a = Number.isInteger(index) ? p.accounts[index] : undefined
  if (!a) throw new ValidationError(`平台 ${p.id}: 下标无效: ${index}`)
  if (!isAvailable(p, a)) throw new ValidationError(`平台 ${p.id}: 账号 #${index} ${a.name} 不可用（停用/满额/URL 非法）`)
  p.activeIndex = index
}

export function setStatus(p, index, status) {
  const a = Number.isInteger(index) ? p.accounts[index] : undefined
  if (!a) throw new ValidationError(`平台 ${p.id}: 下标无效: ${index}`)
  if (!STATUSES.includes(status)) throw new ValidationError(`status 非法: ${status}`)
  a.status = status
}

export function formatEvent(e) {
  const usage = `${e.used}/${e.limit}`
  if (e.type === 'warn') return `[WARN] ${e.platform} ${e.account} ${usage} 已达预警阈值`
  if (e.type === 'circuit-breaker') {
    return `[CIRCUIT-BREAKER] ${e.platform} ${e.account} 满额(${usage})，切换 #${e.from} → #${e.to} ${e.toAccount}`
  }
  return `[ALERT] ${e.platform} 全部账号已满额/不可用`
}

export function runtimePlatform(p, includeUrls) {
  return {
    activeIndex: p.activeIndex,
    accounts: p.accounts.map((a) => ({
      name: a.name,
      ...(includeUrls && { url: a.url }),
      used: a.used,
      status: a.status ?? 'active',
    })),
  }
}

export function toRuntime(items, includeUrls = false) {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    platforms: Object.fromEntries(items.map((p) => [p.id, runtimePlatform(p, includeUrls)])),
  }
}

export async function sendAlert(fetchImpl, url, payload) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, at: new Date().toISOString() }),
  }).catch((e) => {
    throw new Error(`webhook 发送失败: ${e.message}`, { cause: e })
  })
  if (!res.ok) throw new Error(`webhook 发送失败: HTTP ${res.status}`)
}

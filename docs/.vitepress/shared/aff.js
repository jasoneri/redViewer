// 推广卡片唯一数据源：改链接 / 换备用账号 / 记录额度都只动这里
// quota.limit 为 null 表示不设上限；verified 为 false 表示规则来自非官方来源，待核实
// accounts 里第 0 项为主号；满额后取消注释备号并把 activeIndex 改成 1
// account.status: active | full | disabled；@aff-data-start/end 区间由 scripts/aff/rotate.mjs 读写，写回时区内注释会丢失

// @aff-data-start
export const AFF_ITEMS = [
  {
    id: 'siliconflow',
    name: '硅基流动',
    desc: 'AI 模型云服务（需实名认证）',
    logo: '/aff/siliconflow.png',
    quota: { limit: null, note: '推荐官计划活动期内不限', verified: true, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      { name: '主号', url: 'https://cloud.siliconflow.cn/i/j0SGXRO6', used: 0, status: 'active' },
      // { name: '备号', url: 'https://cloud.siliconflow.cn/i/XXXXXXXX', used: 0 },
    ],
  },
  {
    id: 'yuque',
    name: '语雀',
    desc: '邀请码: CZULIQ',
    logo: '/aff/yuque.png',
    quota: { limit: null, note: '额度未公开（参考约2人/月，待核实）', verified: false, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [{ name: '主号', url: 'https://www.yuque.com', used: 0, status: 'active' }],
  },
  {
    id: 'codearts',
    name: '码道 CodeArts',
    desc: '华为云 AI 编程',
    logo: '/aff/codearts.svg',
    quota: { limit: null, note: '额度未公开', verified: false, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://devcloud.cn-north-4.huaweicloud.com/chat?source=dmzntgwlb&sourcead=dmzntgwlb1&invitecode=INV-AnTMFIakivpxQqQU5dMIcbdeBfPK2Ok_OaSHlTbMKmoJK1-dHHC8oY67qZD25fchCrbfa4yJbYK4M01NYZUv8q6a0_8Qu2ItTGYSsF93vhXYXBIKL4l8pEq5Jv56vD3GPE9TqdhXiGIVNvo',
        used: 0,
        status: 'active',
      },
    ],
  },
  {
    id: 'qoder',
    name: 'Qoder',
    desc: 'AI 研发编程助手',
    logo: '/aff/qoder.svg',
    quota: { limit: 50, note: '注册/活跃/首购共用名额', verified: true, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://qoder.cn/activities?referral_code=OKwqpialTjbQ01M9RUMyrf9RHzztWQ0V',
        used: 0,
        status: 'active',
      },
      // { name: '备号', url: 'https://qoder.cn/activities?referral_code=XXXXXXXX', used: 0 },
    ],
  },
  {
    id: 'autoclaw',
    name: 'AutoClaw',
    desc: '智谱 AI Agent 助手',
    logo: '/aff/autoclaw.png',
    quota: { limit: 5, note: '第三方评测数据', verified: false, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://autoglm.zhipuai.cn/misc/autoclaw-invite?activity_id=autoclaw_fission&channel=fission&source_location=credits_page&target_app=autoclaw&target_app_version=2.5.3&os=win&IC=856JKPG5',
        used: 0,
        status: 'active',
      },
    ],
  },
  {
    id: 'xiaohuanxiong',
    name: '商汤小浣熊',
    desc: '能搞定工作的 AI 助手',
    logo: '/aff/raccoon-official.png',
    quota: { limit: 20, note: '超出仍建立关系但不发奖', verified: true, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://xiaohuanxiong.com/events/refer?code=97e6473f3b7b4011a20f58f51a511519&utm_source=friend_invitation_action',
        used: 0,
        status: 'active',
      },
    ],
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    desc: '腾讯云 AI 办公 Agent',
    logo: '/aff/workbuddy.svg',
    quota: { limit: null, note: '额度未公开', verified: false, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://www.workbuddy.cn/events/invite?inviteCode=uul77x3rt02oujcz',
        used: 0,
        status: 'active',
      },
    ],
  },
  {
    id: 'trae',
    name: 'Trae',
    desc: '字节 AI IDE',
    logo: '/aff/trae.png',
    quota: { limit: null, note: '封顶 3500 积分（约 7 人）', verified: true, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      {
        name: '主号',
        url: 'https://www.trae.cn/events/code-fission/V2BX6DS6BWVL?utm_source=copy_link&utm_medium=code_fission',
        used: 0,
        status: 'active',
      },
    ],
  },
  {
    id: 'tabbit',
    name: 'Tabbit 浏览器',
    desc: 'Your Life Co-Pilot',
    logo: '/aff/tabbit.png',
    quota: { limit: null, note: '三段奖励无封顶', verified: true, warnRatio: 0.8 },
    activeIndex: 0,
    accounts: [
      { name: '主号', url: 'https://web.tabbit.com/activity/invite/7DE12D79', used: 0, status: 'active' },
    ],
  },
]
// @aff-data-end

const STATUSES = ['active', 'full', 'disabled']
const LOCAL_HTTP_HOSTS = ['localhost', '127.0.0.1']

export function isSafeAffUrl(url) {
  if (typeof url !== 'string' || url.includes('{{')) return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOCAL_HTTP_HOSTS.includes(parsed.hostname))
}

export function isAccountExhausted(account, quota) {
  return (
    account.status === 'full' ||
    account.status === 'disabled' ||
    (quota.limit !== null && account.used >= quota.limit)
  )
}

const isUsable = (account, quota) =>
  (account.status ?? 'active') === 'active' && isSafeAffUrl(account.url) && !isAccountExhausted(account, quota)

// 顺序主备：activeIndex 可用则用，否则按数组顺序取首个可用；全不可用时停在 activeIndex，不回绕已满账号
export function resolveItemState(item) {
  const { id, quota, activeIndex, accounts } = item
  const current = accounts[activeIndex]
  let configError = null
  if (!current) configError = `${id}: activeIndex ${activeIndex} 越界`
  else if (!isSafeAffUrl(current.url)) configError = `${id}: accounts[${activeIndex}].url 非法或为占位符`
  const picked = current && isUsable(current, quota) ? current : accounts.find((a) => isUsable(a, quota))
  const exhausted = !picked
  const account = picked ?? (configError ? null : current)
  return {
    index: accounts.indexOf(account),
    account,
    exhausted,
    nearLimit: !exhausted && quota.limit !== null && account.used / quota.limit >= (quota.warnRatio ?? 0.8),
    configError,
  }
}

export function activeAccount(item) {
  return resolveItemState(item).account
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const fail = (msg) => {
  throw new Error(`远端 aff 配置非法: ${msg}`)
}

function mergeRemoteAccount(where, base, remote) {
  if (!isRecord(remote)) fail(`${where} 须为对象`)
  const { name = base?.name, url = base?.url, used, status } = remote
  if (typeof name !== 'string' || !name) fail(`${where}.name 缺失`)
  if (!(Number.isFinite(used) && used >= 0)) fail(`${where}.used 须为非负有限数`)
  if (!STATUSES.includes(status)) fail(`${where}.status 非法: ${status}`)
  if (!isSafeAffUrl(url)) fail(`${where}.url 缺失、非法或为占位符`)
  return { name, url, used, status }
}

export function mergeRemoteAffConfig(baseItems, payload) {
  if (!isRecord(payload)) fail('payload 须为对象')
  if (payload.version !== 1) fail(`version 须为 1，实际 ${payload.version}`)
  const { platforms } = payload
  if (!isRecord(platforms)) fail('platforms 须为对象')
  const unknown = Object.keys(platforms).find((id) => !baseItems.some((item) => item.id === id))
  if (unknown !== undefined) fail(`未知平台 ${unknown}`)
  return baseItems.map((item) => {
    const remote = platforms[item.id]
    if (remote === undefined) return item
    if (!isRecord(remote)) fail(`${item.id} 须为对象`)
    const { activeIndex, accounts } = remote
    if (!Array.isArray(accounts) || !accounts.length) fail(`${item.id}.accounts 须为非空数组`)
    if (!Number.isInteger(activeIndex) || !accounts[activeIndex]) fail(`${item.id}.activeIndex 越界`)
    return {
      ...item,
      activeIndex,
      accounts: accounts.map((a, i) => mergeRemoteAccount(`${item.id}.accounts[${i}]`, item.accounts[i], a)),
    }
  })
}

export async function loadRemoteAffItems(url, baseItems, fetchImpl = fetch, timeoutMs = 5000) {
  url = (url ?? '').trim()
  if (!url) return { items: baseItems, source: 'local', error: null }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`请求超时 ${timeoutMs}ms`)), timeoutMs)
  try {
    if (url.includes('{{')) throw new Error('VITE_AFF_CONFIG_URL 仍为未替换占位符')
    const res = await fetchImpl(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return { items: mergeRemoteAffConfig(baseItems, await res.json()), source: 'remote' }
  } catch (error) {
    console.error('[aff] 远端配置加载失败，已回退本地 aff.js', { url, error })
    return { items: baseItems, source: 'fallback', error }
  } finally {
    clearTimeout(timer)
  }
}

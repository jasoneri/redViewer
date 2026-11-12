/**
 * 阅读进度记录（dev-ui-4 / reader-polish P1-C）
 *
 * 目标：导航动作自动记录，不需要用户点「记录当前页」。单一写入入口 + 单一清删入口，
 * 供 book.vue / PageReader.vue / 删书回调共用，避免三处各写一遍 localStorage。
 *
 * 键与格式
 *  - 新键（带库归属）：`lib \x1f book \x1f ep`，lib 为 manga/doujin，ep 可为空
 *  - 旧键（历史数据）：有章节 `${book}#${ep}`，无章节就是 `book`；读取侧继续兼容，不丢老用户进度
 *  - 值：`{ v:2, page, pageTotal, at, lib }` 页语义；历史 v1 是纯数字（图索引），读取侧映射
 *
 * 为什么要按库分键（而不是只加一个 lib 字段）
 *  - 主书库有两个模式（manga / doujin，后端 switch_ero 切换），两者共用同一份 pageRecords。
 *    同名书在两个库都存在时，只加 lib 字段仍然共用同一个键：后写的会覆盖先写的，
 *    更隐蔽的是「同页写入」走去重分支时会把对方的 lib 静默改写 —— 对方进度就此消失。
 *  - 把库编码进键，两库的记录天然是两条，互不覆盖，也不存在归属抢占。
 *
 * 分隔符为什么用 \x1f 而不是 '#'
 *  - 书名是磁盘目录名，可以合法包含 '#'。旧键 `${book}#${ep}` 用 '#' 拼接，
 *    书 "A" 的前缀 "A#" 会命中书 "A#B" 的章节键 "A#B#1"，导致串档与误删。
 *  - \x1f（Unit Separator）不可能出现在目录名里，前缀扫描不再有歧义。
 *
 * lib 参数的两档语义（改这里之前先读完）
 *  - lib 给定（列表页徽章 / 恢复阅读按钮）：只认该库，保证不串库。
 *  - lib 为空（阅读页还原 / 阅读设置）：不限定库 —— 必须先查当前库新键，再查另一库新键，
 *    都没有才落旧键。**只要有记录就必须读得出来**，不许返回 null。
 *    阅读页 URL 只带 book + ep，不知道该书来自哪个库，这是它能还原的唯一途径。
 *
 * 已知限制（不修，需改路由契约才能解决）
 *  - 同名书同时存在于两个库且都读过时，阅读页（lib 为空）会优先还原当前模式的库。
 *    若两库都有同名书，可能还原成另一库的页码。列表页因为传了 lib，不受影响。
 */

const KEY_SEP = '\u001f'

/**
 * 生成进度键。
 * lib 传空 = 生成历史格式（仅供读取侧兼容旧数据；写入一律带 lib）。
 */
export const progressKey = (book, ep, lib = '') =>
  lib ? `${lib}${KEY_SEP}${book}${KEY_SEP}${ep || ''}` : (ep ? `${book}#${ep}` : book)

/** 某本书在某个库下的章节键前缀（新格式）。 */
const chapterPrefix = (book, lib) => `${lib}${KEY_SEP}${book}${KEY_SEP}`

export const LIBRARY_MANGA = 'manga'
export const LIBRARY_DOUJIN = 'doujin'

const isV2 = (v) => v && typeof v === 'object' && typeof v.page === 'number'

/** 当前所在书库模式（写记录时盖章用）。 */
export const activeLibrary = (store) => (store?.viewSettings?.isEro ? LIBRARY_DOUJIN : LIBRARY_MANGA)

/** 另一个库。lib 为空/未知时按 manga 处理，保证总能返回一个合法库名。 */
const otherLibrary = (lib) => (lib === LIBRARY_DOUJIN ? LIBRARY_MANGA : LIBRARY_DOUJIN)

/** 记录的库归属；老数据（v1 数字 / 未盖章的 v2）返回 null = 归属未知。 */
export function recordLibrary(rec) {
  if (!isV2(rec)) return null
  return rec.lib === LIBRARY_MANGA || rec.lib === LIBRARY_DOUJIN ? rec.lib : null
}

/**
 * 记录是否属于某个库。归属未知（老记录）一律放行，否则老用户的进度会集体消失。
 * lib 传空 = 不做过滤。
 */
export function recordMatchesLibrary(rec, lib) {
  if (!lib) return true
  const owner = recordLibrary(rec)
  return owner === null || owner === lib
}

/**
 * 列出一本书在某个库下的所有**章节**进度键（新键 + 兼容旧键）。
 * lib 为空 = 不限库（新键扫两库）。
 *
 * 关键：必须排除 ep 为空的裸键（整本进度）。新键的裸键是 `lib␟book␟`，
 * 章节键是 `lib␟book␟ep`，前者是后者的前缀 —— 若不排除，整本记录会被当成
 * 一个空章节计入，让 resumeTarget 以为「没有具体章节」，从而永远退回第一话。
 */
export function listChapterProgressKeys(records, book, lib = '') {
  if (!book || !records) return []
  const keys = []
  // lib 给定只扫一个库；为空扫两库
  const libs = lib ? [lib] : [LIBRARY_MANGA, LIBRARY_DOUJIN]
  for (const candidateLib of libs) {
    const prefix = chapterPrefix(book, candidateLib)
    for (const key of Object.keys(records)) {
      // prefix 已含结尾分隔符，裸键 `lib␟book␟` 的剩余部分为空 → 不是章节
      if (!key.startsWith(prefix)) continue
      if (key.length === prefix.length) continue
      keys.push(key)
    }
  }
  const legacyPrefix = `${book}#`
  for (const key of Object.keys(records)) {
    if (!key.startsWith(legacyPrefix)) continue
    if (key.includes(KEY_SEP)) continue
    if (!recordMatchesLibrary(records[key], lib)) continue
    keys.push(key)
  }
  return keys
}

/**
 * 从任意进度键里解出书名。
 * 新键 `lib\x1fbook\x1fep` → book；旧键 `book#ep` → book；裸键 → 原值。
 */
export function bookNameFromProgressKey(key) {
  if (!key) return ''
  if (key.includes(KEY_SEP)) {
    const parts = key.split(KEY_SEP)
    return parts.length >= 2 ? parts[1] : ''
  }
  return key.includes('#') ? key.split('#')[0] : key
}

/** 「最近读的章节」指针的存储键：按库隔离（两库同名书各记各的）。 */
const lastEpKey = (book, lib) => `${lib}${KEY_SEP}${book}`

/**
 * 记录「这本书最近读的章节」。
 *
 * 为什么需要这个显式指针，而不是从 pageRecords 的 at 里猜：
 *  - 老数据的记录大多没有 at（at 是后来才加的字段），只要其中某一条被盖了 at，
 *    「取 at 最大」就永远只会选中它 —— 典型表现是恢复阅读永远回到同一话。
 *  - 更糟的是自锁：点「恢复阅读」进入那一话 → 该话 at 被刷新 → 下次还是它。
 *  - 所以「最近读了哪一章」必须由写入路径显式告知，不能靠推断。
 *
 * 只记章节（ep 非空）。整本阅读（ep 为空）不产生指针，避免单本封面把章节指针冲掉。
 */
export function recordLastReadEpisode(store, book, ep, lib = '') {
  if (!book || !ep) return false
  if (!store) return false
  if (!store.lastReadEpRecords) store.lastReadEpRecords = {}
  const resolvedLib = lib || activeLibrary(store)
  const key = lastEpKey(book, resolvedLib)
  if (store.lastReadEpRecords[key] === ep) return false
  store.lastReadEpRecords[key] = ep
  try {
    localStorage.setItem('lastReadEpRecords', JSON.stringify(store.lastReadEpRecords))
  } catch (_) {
    /* 配额满/隐私模式：内存态仍可用 */
  }
  return true
}

/** 读取「这本书最近读的章节」；没有则返回空串。 */
export function readLastReadEpisode(store, book, lib = '') {
  if (!book || !store) return ''
  const records = store.lastReadEpRecords || {}
  const resolvedLib = lib || activeLibrary(store)
  const hit = records[lastEpKey(book, resolvedLib)]
  return typeof hit === 'string' ? hit : ''
}

/** 清除指针（删书 / 清除本书记录时同步）。 */
function clearLastReadEpisode(store, book, lib = '') {
  if (!book || !store || !store.lastReadEpRecords) return false
  const resolvedLib = lib || activeLibrary(store)
  const key = lastEpKey(book, resolvedLib)
  if (store.lastReadEpRecords[key] === undefined) return false
  delete store.lastReadEpRecords[key]
  try {
    localStorage.setItem('lastReadEpRecords', JSON.stringify(store.lastReadEpRecords))
  } catch (_) {
    /* 同上 */
  }
  return true
}

/**
 * 汇总一本书的全部章节进度。
 * 扫两类键，合并后按 at 取最新：
 *  - 新键 `lib\x1fbook\x1fep`（当前写入格式，天然按库隔离）
 *  - 旧键 `book#ep`（历史数据，只在 lib 匹配或无 lib 标记时纳入）
 *
 * lib 两档：给定 → 只扫该库；为空 → 扫两库新键（同章节跨库重复出现时取 at 最新的那条，
 * 避免两库同名书的章节被重复计数）。
 * 返回 { epsRead, epsTotal, lastEp, lastRec }；无记录返回 null。
 */
export function bookProgressSummary(store, book, eps = [], lib = '') {
  if (!book) return null
  const records = store.pageRecords || {}
  // ep → { ep, rec, at }，跨库同章节按 at 取最新
  const byEp = new Map()
  const consider = (ep, rec) => {
    const at = isV2(rec) && typeof rec.at === 'number' ? rec.at : null
    const existing = byEp.get(ep)
    if (!existing) {
      byEp.set(ep, { ep, rec, at })
      return
    }
    // 有 at 的优先；都无 at / 都有 at 时按 at 大小取新
    if (existing.at === null && at !== null) byEp.set(ep, { ep, rec, at })
    else if (existing.at !== null && at !== null && at > existing.at) byEp.set(ep, { ep, rec, at })
  }

  // 新键：lib 给定只扫一个库；为空扫两库
  const libs = lib ? [lib] : [LIBRARY_MANGA, LIBRARY_DOUJIN]
  for (const candidateLib of libs) {
    const prefix = chapterPrefix(book, candidateLib)
    for (const key of Object.keys(records)) {
      if (!key.startsWith(prefix)) continue
      // 裸键 `lib␟book␟`（ep 为空）是整本进度，不是章节 —— 不能计入章节汇总，
      // 否则它的 at 会顶掉真正的最近章节，让 resumeTarget 退回第一话。
      if (key.length === prefix.length) continue
      consider(key.slice(prefix.length), records[key])
    }
  }

  // 旧键：`book#ep`（历史数据，lib 给定时按归属校验）
  const legacyPrefix = `${book}#`
  for (const key of Object.keys(records)) {
    if (!key.startsWith(legacyPrefix)) continue
    if (key.includes(KEY_SEP)) continue  // 新格式键不会以 book# 开头，防御性跳过
    const rec = records[key]
    if (!recordMatchesLibrary(rec, lib)) continue
    consider(key.slice(legacyPrefix.length), rec)
  }

  const chapters = [...byEp.values()]
  if (!chapters.length) {
    // 无章节键：单本记录的裸键（新格式 lib\x1fbook\x1f）
    for (const candidateLib of libs) {
      const bareNew = records[progressKey(book, '', candidateLib)]
      if (bareNew !== undefined) return { epsRead: 1, epsTotal: 1, lastEp: '', lastRec: bareNew }
    }
    const bare = records[book]
    if (bare !== undefined && recordMatchesLibrary(bare, lib)) {
      return { epsRead: 1, epsTotal: 1, lastEp: '', lastRec: bare }
    }
    return null
  }
  const stamped = chapters.filter((c) => c.at !== null)
  let last = stamped.length
    ? stamped.reduce((a, b) => (b.at >= a.at ? b : a))
    : chapters[chapters.length - 1]
  return {
    epsRead: chapters.length,
    epsTotal: eps.length || chapters.length,
    lastEp: last.ep,
    lastRec: last.rec
  }
}

/**
 * 「恢复阅读」目标（fluent-continue 按钮）：
 *  - 最近读的章节还没读完（page < pageTotal-1）→ 回到那一章
 *  - 已读完 → 顺延到章节列表里的下一章；已是最后一章则停在最后一章
 * 返回 { ep, page } 或 null（没有任何记录）。
 * 页码交由 /book 阅读页按记录自行还原（restorePage 链路），这里只做章节定位。
 * 传入 eps：[{ep}] 章节列表，用于确定顺延目标与区分单本/系列。
 * lib：库归属过滤。注意「有章节 → doujinshi 列表」这条判断由调用方按书目数据决定，
 *     不能只看 eps，因为部分同人志本身就是多章节的。
 */
export function resumeTarget(store, book, eps = [], lib = '') {
  if (!book) return null
  const single = readProgress(store, book, '', lib)
  const singleUsable = single !== null && recordMatchesLibrary(single, lib)
  if (!eps.length) {
    // 无章节列表：单本记录即目标
    return singleUsable ? { ep: '', page: isV2(single) ? single.page : 0 } : null
  }

  // 优先用显式「最近读章节」指针 —— 它是写入时告知的事实，不靠 at 推断。
  // 指针指向的章节必须仍在当前 eps 列表里（章节可能已被删）。
  const pointerEp = readLastReadEpisode(store, book, lib)
  const pointerChapter = pointerEp ? eps.find((e) => e.ep === pointerEp) : null
  if (pointerChapter) {
    const rec = readProgress(store, book, pointerEp, lib)
    const page = isV2(rec) ? rec.page : 0
    const total = isV2(rec) ? (rec.pageTotal || 0) : 0
    const finished = total > 0 && page >= total - 1
    if (!finished) return { ep: pointerEp, page }
    // 该章已读完 → 顺延下一章
    const idx = eps.findIndex((e) => e.ep === pointerEp)
    if (idx >= 0 && idx < eps.length - 1) return { ep: eps[idx + 1].ep, page: 0 }
    return { ep: pointerEp, page }
  }

  // 无指针（老数据 / 只读过整本）：退回章节汇总
  const summary = bookProgressSummary(store, book, eps, lib)
  // summary.lastEp 可能指向已从章节列表里删掉的一话（进度记录不随删书清理），
  // 必须校验它仍在 eps 里，否则按钮会指向一个点不开的章节。
  const summaryChapter = summary && summary.lastEp ? eps.find((e) => e.ep === summary.lastEp) : null
  if (!summary || !summaryChapter) {
    // 只有裸 book 键的老数据 / 汇总指向已删章节：从第一章开始
    return singleUsable ? { ep: eps[0].ep, page: 0 } : null
  }
  const rec = summary.lastRec
  const page = isV2(rec) ? rec.page : 0
  const total = isV2(rec) ? (rec.pageTotal || 0) : 0
  const finished = total > 0 && page >= total - 1
  if (!finished) return { ep: summary.lastEp, page }
  // 读完 → 顺延下一章
  const idx = eps.findIndex((e) => e.ep === summary.lastEp)
  if (idx >= 0 && idx < eps.length - 1) return { ep: eps[idx + 1].ep, page: 0 }
  return { ep: summary.lastEp, page }
}

/**
 * 读取进度。返回 `{v:2,page,pageTotal}`、历史纯数字（图索引）或 null。
 *
 * lib 两档语义见模块顶部注释：
 *  - lib 给定 → 只认该库（列表页徽章 / 恢复阅读，保证不串库）
 *  - lib 为空 → 不限库：当前库新键 → 另一库新键 → 旧键 → 旧裸键
 *
 * 阅读页（PageReader / book / kemono_book）走的是 lib 为空这一档：URL 只有 book + ep，
 * 不知道来源库，所以两个库的新键都要试，否则写进新键的记录永远读不出来（历史上就是这样丢页的）。
 */
export function readProgress(store, book, ep = '', lib = '') {
  if (!book) return null
  const records = store.pageRecords || {}

  // 1) 新键。lib 给定只试一个库；lib 为空则「当前库优先、再试另一库」
  const preferred = lib || activeLibrary(store)
  const newKeys = lib ? [preferred] : [preferred, otherLibrary(preferred)]
  for (const candidateLib of newKeys) {
    const hit = records[progressKey(book, ep, candidateLib)]
    if (hit !== undefined) return hit
  }

  // 2) 旧键 `book#ep`（历史数据）。lib 给定时仍按归属校验；lib 为空则全接受
  const exactLegacy = records[book && ep ? `${book}#${ep}` : book]
  if (exactLegacy !== undefined && recordMatchesLibrary(exactLegacy, lib)) return exactLegacy

  // 3) 旧裸键（老数据只有整本记录，且只在查章节时兜底）
  if (ep) {
    const bare = records[book]
    if (bare !== undefined && recordMatchesLibrary(bare, lib)) return bare
  }
  return null
}

/**
 * 写入进度（页语义）。值未变化时不写 localStorage，避免滚动模式下高频无谓落盘。
 * extra：可选 {px, w} —— 滚动模式的像素提示，用于下次精确还原（页语义仍是权威字段）
 * 每次落盘都盖 at 时间戳：resumeTarget 的「最近读章节」靠它判定（键插入序不可靠）。
 *
 * 键里带库：manga/doujin 的同名书是两条独立记录，互不覆盖、不存在归属改写。
 * 顺带把同书同章的旧格式键迁到新键（迁移后删除旧键，避免同一进度出现两份）。
 */
export function writeProgress(store, book, ep, page, pageTotal, extra = null) {
  if (!book || typeof page !== 'number') return false
  const lib = activeLibrary(store)

  // 「最近读章节」指针：只要发生了章节写盘，就记下这是最近读的那一话。
  // 必须在去重分支之前记 —— 同页重复写入也要刷新指针（否则切回旧章节再退出，
  // 指针还停在更早的章节上）。
  if (ep) recordLastReadEpisode(store, book, ep, lib)

  const key = progressKey(book, ep, lib)
  const records = store.pageRecords
  const prev = records[key]
  const px = extra && typeof extra.px === 'number' ? extra.px : undefined
  const now = Date.now()

  if (isV2(prev) && prev.page === page && prev.pageTotal === pageTotal
      && (px === undefined || prev.px === px)) {
    // 内容没变，只刷新「最近读」时间（at 不参与去重比较）
    if (prev.at !== now) {
      prev.at = now
      persist(store, 'pageRecords')
    }
    return false
  }

  const rec = { v: 2, page, pageTotal, at: now, lib }
  if (px !== undefined) {
    rec.px = px
    if (extra.w) rec.w = extra.w
  } else if (isV2(prev) && prev.px !== undefined) {
    // 翻页模式不带像素：沿用上次的像素提示，免得滚动模式的精确还原被冲掉
    rec.px = prev.px
    if (prev.w) rec.w = prev.w
  }
  records[key] = rec

  // 旧格式键迁移：同书同章的历史记录（归属未知或同库）已被新键取代，删掉避免重复
  const legacyKey = ep ? `${book}#${ep}` : book
  const legacyRec = records[legacyKey]
  if (legacyKey !== key && legacyRec !== undefined && recordMatchesLibrary(legacyRec, lib)) {
    delete records[legacyKey]
  }

  persist(store, 'pageRecords')
  return true
}

/** 删除单条键（pageRecords 与 scrollTopRecords 同步），返回是否删掉了东西。 */
function deleteKey(store, key) {
  let touched = false
  if (store.pageRecords?.[key] !== undefined) {
    delete store.pageRecords[key]
    touched = true
  }
  if (store.scrollTopRecords?.[key] !== undefined) {
    delete store.scrollTopRecords[key]
    touched = true
  }
  return touched
}

/**
 * 清除一本书的进度记录，返回是否清掉了东西。
 * 只清当前库：另一个库里的同名书是独立记录，不该跟着被删。
 * 覆盖四种来源：新键（当前库）、旧键 `book#ep`、旧裸键 `book`、滚动像素记录。
 */
export function clearProgress(store, book, ep = '') {
  if (!book) return false
  const records = store.pageRecords || {}
  const lib = activeLibrary(store)
  let touched = false
  // 最近读章节指针同步清理，否则清完记录按钮还会指向已清空的那一话
  if (!ep) {
    if (clearLastReadEpisode(store, book, lib)) touched = true
  } else if (readLastReadEpisode(store, book, lib) === ep) {
    // 只清单章但恰好是指针指向的章节：指针作废，交回章节汇总
    clearLastReadEpisode(store, book, lib)
  }

  const removeKeys = (keys) => {
    for (const k of keys) {
      if (deleteKey(store, k)) touched = true
    }
  }

  if (ep) {
    removeKeys([progressKey(book, ep, lib), progressKey(book, ep)])
    // 章节级删除时，历史裸键也一并清（老数据只有整本记录）
    const bare = records[book]
    if (bare !== undefined && recordMatchesLibrary(bare, lib)) removeKeys([book])
  } else {
    // 整本书：新键前缀 + 旧键前缀，都限定当前库
    const newPrefix = `${lib}${KEY_SEP}${book}${KEY_SEP}`
    const legacyPrefix = `${book}#`
    const keys = Object.keys(store.pageRecords || {})
    removeKeys(keys.filter((k) => k.startsWith(newPrefix)))
    removeKeys(keys.filter((k) => {
      if (!k.startsWith(legacyPrefix) || k.includes(KEY_SEP)) return false
      return recordMatchesLibrary(store.pageRecords[k], lib)
    }))
    const bare = records[book]
    if (bare !== undefined && recordMatchesLibrary(bare, lib)) removeKeys([book])
    removeKeys(keys.filter((k) => k === progressKey(book, '', lib)))
    // 滚动记录同样按前缀清（key 与 pageRecords 一致）
    const scrollKeys = Object.keys(store.scrollTopRecords || {})
    removeKeys(scrollKeys.filter((k) => k.startsWith(newPrefix) || k.startsWith(legacyPrefix)))
  }

  if (touched) {
    if (store.pageRecords) persist(store, 'pageRecords')
    if (store.scrollTopRecords) persist(store, 'scrollTopRecords')
  }
  return touched
}

function persist(store, field) {
  try {
    localStorage.setItem(field, JSON.stringify(store[field] || {}))
  } catch (_) {
    /* 隐私模式/配额满：内存态仍可用，不阻断阅读 */
  }
}

/**
 * 防抖记录器：滚动/翻页这类高频事件用，静默写盘。
 * book/ep 可传值或取值函数——阅读页同路由换书时 query 会变，取值函数保证 flush 落在正确的键上。
 * 返回 { push(page, pageTotal), flush(), cancel() }
 */
export function createProgressRecorder(store, book, ep = '', delay = 800) {
  const resolve = (v) => (typeof v === 'function' ? v() : v)
  let timer = null
  let pending = null
  const flush = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (pending) {
      writeProgress(store, resolve(book), resolve(ep), pending.page, pending.pageTotal, pending.extra)
      pending = null
    }
  }
  const cancel = () => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    pending = null
  }
  // 兜底守卫：上游组件初始化时的首个空事件（pageTotal=0 / 非数字）不是有效进度，
  // 放进来会把真实存档覆盖成第 0 页。守卫放在这个唯一写入口，任何调用方都绕不过去。
  const push = (page, pageTotal, extra = null) => {
    if (!pageTotal || !Number.isFinite(page)) return false
    pending = { page, pageTotal, extra }
    if (timer) clearTimeout(timer)
    timer = setTimeout(flush, delay)
    return true
  }
  return { push, flush, cancel }
}

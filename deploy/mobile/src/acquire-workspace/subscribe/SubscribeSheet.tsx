import { useEffect, useMemo, useState } from 'react'
import { BellPlus, Check, LoaderCircle, Plus, RefreshCw, Save, Search, Send, Trash2, X } from 'lucide-react'
import type {
  CgsSearchCandidate,
  CgsSearchBookInfo,
  CgsSubscriptionBookCandidate,
  CgsSubscriptionConfig,
  CgsSubscriptionMode,
  SubscribeSheetActions,
  SubscribeSheetView,
} from '../acquireTypes'
import type { CgsBook } from '../../mobileStore'

const WEEKDAYS = [
  { id: '1', label: '一' },
  { id: '2', label: '二' },
  { id: '3', label: '三' },
  { id: '4', label: '四' },
  { id: '5', label: '五' },
  { id: '6', label: '六' },
  { id: '7', label: '日' },
]

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
}

function candidateFromCgsBook(book: CgsBook): CgsSubscriptionBookCandidate | null {
  const site = text(book.source || book.site || book.spider_name).trim()
  const url = text(book.url || book.preview_url).trim()
  const title = text(book.title || book.name).trim()
  if (!site || !url || !title) return null
  return { site, url, title }
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase()
}

function candidateKey(candidate: CgsSubscriptionBookCandidate): string {
  return `${normalizeKey(candidate.site)}\n${normalizeKey(candidate.url)}`
}

function dedupeCandidates(candidates: CgsSubscriptionBookCandidate[]): CgsSubscriptionBookCandidate[] {
  const seen = new Set<string>()
  return candidates.filter((candidate) => {
    const key = candidateKey(candidate)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function existingBookIndex(draft: CgsSubscriptionConfig, candidate: CgsSubscriptionBookCandidate): number {
  const key = candidateKey(candidate)
  return draft.broadcaster.books.findIndex((book) => candidateKey(book) === key)
}

function sourceTitle(bookInfo: CgsSearchBookInfo | null): string {
  return bookInfo?.title || bookInfo?.book || '当前漫画'
}

function sourceMeta(bookInfo: CgsSearchBookInfo | null): string {
  if (!bookInfo) return ''
  return [
    bookInfo.artist,
    bookInfo.source,
    bookInfo.episode_count ? `${bookInfo.episode_count} 话` : '',
  ].map((item) => text(item).trim()).filter(Boolean).join(' · ')
}

function preferredSourceCandidate(candidates: CgsSearchCandidate[]): CgsSearchCandidate | undefined {
  return candidates.find((candidate) => candidate.key === 'title') || candidates[0]
}

function updateDraft(actions: SubscribeSheetActions, updater: (draft: CgsSubscriptionConfig) => CgsSubscriptionConfig) {
  actions.setDraft(updater)
}

export function SubscribeSheet({
  view,
  actions,
}: {
  view: SubscribeSheetView
  actions: SubscribeSheetActions
}) {
  const [profileName, setProfileName] = useState('default')
  const [followBid, setFollowBid] = useState('')
  const [followAlias, setFollowAlias] = useState('')
  const draft = view.draft
  const busy = Boolean(view.busy)
  const cgsCandidates = useMemo(
    () => dedupeCandidates(view.cgsBooks.map(candidateFromCgsBook).filter((item): item is CgsSubscriptionBookCandidate => Boolean(item))),
    [view.cgsBooks],
  )

  useEffect(() => {
    if (view.open && !view.draft && !view.busy) void actions.refresh()
  }, [view.open])

  useEffect(() => {
    if (draft?.customname) setProfileName(draft.customname)
  }, [draft?.customname])

  const currentProfile = draft?.customname || 'default'
  const refreshProfile = (force = false) => {
    const nextProfile = profileName.trim() || 'default'
    if (!force && nextProfile === currentProfile) return
    void actions.refresh(nextProfile)
  }

  const setMode = (mode: CgsSubscriptionMode) => {
    if (!draft || draft.mode === mode) return
    void actions.switchMode(mode)
  }

  return (
    <>
      <button className="tool-scrim subscribe-sheet-scrim" onClick={actions.close} aria-label="关闭订阅设置面板" />
      <section className="subscribe-sheet" role="dialog" aria-modal="true" aria-label="订阅设置面板">
        <div className="subscribe-sheet-handle" aria-hidden />
        <header className="subscribe-sheet-header">
          <div className="subscribe-sheet-title">
            <BellPlus size={17} />
            <strong>订阅</strong>
          </div>
          <div className="subscribe-sheet-actions">
            <label className="subscribe-profile-field">
              <span>profile</span>
              <input
                value={profileName}
                onChange={(event) => setProfileName(event.target.value)}
                onBlur={() => refreshProfile()}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  refreshProfile(true)
                }}
                aria-label="订阅 profile"
              />
            </label>
            <button type="button" className="icon-only" onClick={() => refreshProfile(true)} disabled={busy} aria-label="刷新订阅配置">
              {view.busy === 'load' ? <LoaderCircle className="spin" size={15} /> : <RefreshCw size={15} />}
            </button>
            <button type="button" className="icon-only primary-action" onClick={() => void actions.save()} disabled={busy || !draft} aria-label="保存订阅配置">
              {view.busy === 'save' ? <LoaderCircle className="spin" size={15} /> : <Save size={15} />}
            </button>
            <button type="button" className="icon-only closeBtn" onClick={actions.close} aria-label="关闭订阅设置面板">
              <X size={15} />
            </button>
          </div>
        </header>

        {view.error && <div className="subscribe-sheet-error" role="alert">{view.error}</div>}

        {!draft ? (
          <div className="subscribe-sheet-loading">
            <LoaderCircle className="spin" size={18} />
            <span>读取订阅配置</span>
          </div>
        ) : (
          <>
            <div className="subscribe-mode-tabs" role="tablist" aria-label="订阅模式">
              <button type="button" role="tab" aria-selected={draft.mode === 'broadcaster'} className={draft.mode === 'broadcaster' ? 'is-active' : ''} onClick={() => setMode('broadcaster')}>追更</button>
              <button type="button" role="tab" aria-selected={draft.mode === 'subscriber'} className={draft.mode === 'subscriber' ? 'is-active' : ''} onClick={() => setMode('subscriber')}>订阅源</button>
            </div>

            {draft.mode === 'broadcaster' ? (
              <BroadcasterPanel view={view} actions={actions} candidates={cgsCandidates} />
            ) : (
              <SubscriberPanel
                draft={draft}
                busy={busy}
                followBid={followBid}
                followAlias={followAlias}
                setFollowBid={setFollowBid}
                setFollowAlias={setFollowAlias}
                actions={actions}
              />
            )}
          </>
        )}
      </section>
    </>
  )
}

function BroadcasterPanel({
  view,
  actions,
  candidates,
}: {
  view: SubscribeSheetView
  actions: SubscribeSheetActions
  candidates: CgsSubscriptionBookCandidate[]
}) {
  const draft = view.draft
  if (!draft) return null
  const published = Boolean(draft.broadcaster.share_card?.posted_at)
  const publishBid = text(draft.broadcaster.publish_bid).trim()
  return (
    <div className="subscribe-panel subscribe-broadcaster-panel">
      <SourceResolverSection view={view} actions={actions} candidates={candidates} draft={draft} />

      <section className="subscribe-section">
        <div className="subscribe-section-head">
          <strong>检查时间</strong>
          <label className="subscribe-time-field">
            <input
              type="time"
              value={draft.broadcaster.schedule.time}
              onChange={(event) => updateDraft(actions, (current) => ({
                ...current,
                broadcaster: {
                  ...current.broadcaster,
                  schedule: { ...current.broadcaster.schedule, time: event.target.value || '21:00' },
                },
              }))}
              aria-label="订阅检查时间"
            />
          </label>
        </div>
        <div className="subscribe-weekdays" aria-label="订阅检查星期">
          {WEEKDAYS.map((day) => {
            const active = draft.broadcaster.schedule.weekdays.includes(day.id)
            return (
              <button
                key={day.id}
                type="button"
                className={active ? 'is-active' : ''}
                aria-pressed={active}
                onClick={() => updateDraft(actions, (current) => {
                  const weekdays = new Set(current.broadcaster.schedule.weekdays)
                  if (weekdays.has(day.id)) weekdays.delete(day.id)
                  else weekdays.add(day.id)
                  return {
                    ...current,
                    broadcaster: {
                      ...current.broadcaster,
                      schedule: { ...current.broadcaster.schedule, weekdays: Array.from(weekdays).sort() },
                    },
                  }
                })}
              >
                {day.label}
              </button>
            )
          })}
        </div>
      </section>

      <section className="subscribe-section">
        <div className="subscribe-publish-row">
          <div>
            <span className="subscribe-kicker">publish bid</span>
            <strong>{publishBid || '未发布'}</strong>
            <span>{published ? `已发布 ${draft.broadcaster.share_card?.posted_at || ''}` : '未发布分享链'}</span>
          </div>
          <button type="button" className="icon-only primary-action" onClick={() => void actions.publishShareCard()} disabled={Boolean(view.busy) || published} aria-label="发布订阅分享链">
            {view.busy === 'publish' ? <LoaderCircle className="spin" size={15} /> : published ? <Check size={15} /> : <Send size={15} />}
          </button>
        </div>
      </section>

      <section className="subscribe-section">
        <div className="subscribe-section-head">
          <strong>追更作品</strong>
          <span>{draft.broadcaster.books.length}</span>
        </div>
        <div className="subscribe-entry-list">
          {draft.broadcaster.books.map((book, index) => (
            <div key={`${book.url}-${index}`} className="subscribe-entry-row">
              <label className="subscribe-switch">
                <input
                  type="checkbox"
                  checked={book.enabled}
                  onChange={(event) => void actions.updateBook(index, { enabled: event.target.checked })}
                  aria-label={`${book.title} 启用追更`}
                />
                <span aria-hidden />
              </label>
              <div>
                <strong>{book.title}</strong>
                <span>{book.site}</span>
              </div>
              <button type="button" className="icon-only danger" onClick={() => void actions.removeBook(index)} disabled={Boolean(view.busy)} aria-label={`移除 ${book.title}`}>
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!draft.broadcaster.books.length && <div className="subscribe-empty">还没有追更作品</div>}
        </div>
      </section>
    </div>
  )
}

function SourceResolverSection({
  view,
  actions,
  candidates,
  draft,
}: {
  view: SubscribeSheetView
  actions: SubscribeSheetActions
  candidates: CgsSubscriptionBookCandidate[]
  draft: CgsSubscriptionConfig
}) {
  const bookInfo = view.sourceBookInfo
  const sourceCandidates = bookInfo?.candidates || []
  const meta = sourceMeta(bookInfo)
  const tags = (bookInfo?.tags || []).slice(0, 3)
  const searchFirstCandidate = () => {
    const preferred = preferredSourceCandidate(sourceCandidates)?.value
    void actions.searchSourceBook(preferred)
  }

  return (
    <section className="subscribe-section subscribe-source-section">
      <div className="subscribe-source-card">
        <div className="subscribe-source-cover">
          {bookInfo?.cover_url ? (
            <img src={bookInfo.cover_url} alt={`${sourceTitle(bookInfo)} 封面`} />
          ) : (
            <BellPlus size={18} aria-hidden />
          )}
        </div>
        <div className="subscribe-source-main">
          <span className="subscribe-kicker">当前漫画</span>
          <strong>{sourceTitle(bookInfo)}</strong>
          {meta && <span>{meta}</span>}
          {tags.length > 0 && (
            <div className="subscribe-source-tags" aria-label="当前漫画标签">
              {tags.map((tag) => <span key={tag}>{tag}</span>)}
            </div>
          )}
        </div>
      </div>

      <div className="subscribe-source-actions">
        <div className="subscribe-source-query-list" aria-label="CGS 搜索词">
          {sourceCandidates.slice(0, 5).map((candidate) => (
            <SearchChip
              key={`${candidate.key}-${candidate.value}`}
              candidate={candidate}
              busy={view.searchBusy || Boolean(view.busy)}
              onSearch={(value) => void actions.searchSourceBook(value)}
            />
          ))}
        </div>
        <button type="button" className="subscribe-source-primary primary-action" onClick={searchFirstCandidate} disabled={view.searchBusy || Boolean(view.busy) || !sourceCandidates.length}>
          {view.searchBusy ? <LoaderCircle className="spin" size={15} /> : <Search size={15} />}
          <span>{view.searchBusy ? '正在搜索' : '搜索 CGS 来源'}</span>
        </button>
      </div>

      <div className="subscribe-section-head subscribe-candidates-head">
        <strong>CGS 来源</strong>
        <span>{candidates.length}</span>
      </div>
      <div className="subscribe-candidate-list">
        {candidates.length ? candidates.slice(0, 6).map((candidate) => (
          <CandidateRow key={`${candidate.site}-${candidate.url}`} candidate={candidate} draft={draft} busy={Boolean(view.busy)} actions={actions} />
        )) : <div className="subscribe-empty">{view.searchBusy ? '正在读取 CGS 来源' : '等待来源搜索'}</div>}
      </div>
    </section>
  )
}

function SearchChip({
  candidate,
  busy,
  onSearch,
}: {
  candidate: CgsSearchCandidate
  busy: boolean
  onSearch: (value: string) => void
}) {
  return (
    <button type="button" className="subscribe-source-chip" onClick={() => onSearch(candidate.value)} disabled={busy} aria-label={`用${candidate.label}搜索 ${candidate.value}`}>
      <span>{candidate.label}</span>
      <strong>{candidate.value}</strong>
    </button>
  )
}

function CandidateRow({
  candidate,
  draft,
  busy,
  actions,
}: {
  candidate: CgsSubscriptionBookCandidate
  draft: CgsSubscriptionConfig
  busy: boolean
  actions: SubscribeSheetActions
}) {
  const added = existingBookIndex(draft, candidate) >= 0
  return (
    <div className={`subscribe-candidate-row${added ? ' is-added' : ''}`}>
      <span className="subscribe-candidate-site">{candidate.site}</span>
      <div className="subscribe-candidate-main">
        <strong>{candidate.title}</strong>
        <span>{candidate.url}</span>
      </div>
      <button type="button" className="subscribe-candidate-add primary-action" onClick={() => void actions.addBook(candidate)} disabled={busy || added} aria-label={`${added ? '已在追更' : '加入追更'} ${candidate.title}`}>
        {added ? <Check size={14} /> : <Plus size={14} />}
        <span>{added ? '已加入' : '加入追更'}</span>
      </button>
    </div>
  )
}

function SubscriberPanel({
  draft,
  busy,
  followBid,
  followAlias,
  setFollowBid,
  setFollowAlias,
  actions,
}: {
  draft: CgsSubscriptionConfig
  busy: boolean
  followBid: string
  followAlias: string
  setFollowBid: (value: string) => void
  setFollowAlias: (value: string) => void
  actions: SubscribeSheetActions
}) {
  const addFollow = () => {
    const bid = followBid.trim()
    if (!bid) return
    void actions.addFollow(bid, followAlias.trim())
    setFollowBid('')
    setFollowAlias('')
  }
  return (
    <div className="subscribe-panel subscribe-subscriber-panel">
      <section className="subscribe-section subscribe-grid-fields">
        <label>
          <span>拉取间隔</span>
          <input
            type="number"
            inputMode="numeric"
            step={1}
            min={1}
            value={draft.subscriber.pull_interval_hours}
            onChange={(event) => updateDraft(actions, (current) => ({
              ...current,
              subscriber: { ...current.subscriber, pull_interval_hours: Math.max(1, Number(event.target.value) || 1) },
            }))}
            aria-label="订阅源拉取间隔小时"
          />
        </label>
        <label>
          <span>回看天数</span>
          <input
            type="number"
            inputMode="numeric"
            step={1}
            min={0}
            value={draft.subscriber.initial_lookback_days}
            onChange={(event) => updateDraft(actions, (current) => ({
              ...current,
              subscriber: { ...current.subscriber, initial_lookback_days: Math.max(0, Number(event.target.value) || 0) },
            }))}
            aria-label="订阅源初始回看天数"
          />
        </label>
        <label className="subscribe-check-row">
          <input
            type="checkbox"
            checked={draft.subscriber.auto_download}
            onChange={(event) => updateDraft(actions, (current) => ({
              ...current,
              subscriber: { ...current.subscriber, auto_download: event.target.checked },
            }))}
            aria-label="自动下载订阅源更新"
          />
          <span>自动下载</span>
        </label>
      </section>

      <section className="subscribe-section">
        <div className="subscribe-follow-form">
          <label>
            <span>bid</span>
            <input value={followBid} onChange={(event) => setFollowBid(event.target.value)} aria-label="新增 follow bid" />
          </label>
          <label>
            <span>alias</span>
            <input value={followAlias} onChange={(event) => setFollowAlias(event.target.value)} aria-label="新增 follow alias" />
          </label>
          <button type="button" className="icon-only primary-action" onClick={addFollow} disabled={busy || !followBid.trim()} aria-label="新增订阅源 follow">
            <Plus size={15} />
          </button>
        </div>
      </section>

      <section className="subscribe-section">
        <div className="subscribe-section-head">
          <strong>订阅源</strong>
          <span>{draft.subscriber.follows.length}</span>
        </div>
        <div className="subscribe-entry-list">
          {draft.subscriber.follows.map((follow, index) => (
            <div key={`${follow.bid}-${index}`} className="subscribe-entry-row">
              <div>
                <strong>{follow.alias || follow.bid}</strong>
                <span>{follow.alias ? follow.bid : follow.added_at || 'follow'}</span>
              </div>
              <button type="button" className="icon-only" onClick={() => {
                setFollowBid(follow.bid)
                setFollowAlias(follow.alias)
              }} disabled={busy} aria-label={`编辑 ${follow.alias || follow.bid}`}>
                <BellPlus size={14} />
              </button>
              <button type="button" className="icon-only primary-action" onClick={() => void actions.updateFollow(index, { bid: followBid.trim() || follow.bid, alias: followAlias.trim() })} disabled={busy} aria-label={`更新 ${follow.alias || follow.bid}`}>
                <Save size={14} />
              </button>
              <button type="button" className="icon-only danger" onClick={() => void actions.removeFollow(index)} disabled={busy} aria-label={`移除 ${follow.alias || follow.bid}`}>
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!draft.subscriber.follows.length && <div className="subscribe-empty">还没有订阅源</div>}
        </div>
      </section>
    </div>
  )
}

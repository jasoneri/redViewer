import { Pause, Play, Settings } from 'lucide-react'
import { CustomIcon } from '../icons/CustomIcon'
import type {
  ReaderGutterSpacingSteps,
  ReaderIntervalTimeBounds,
  ReaderMode,
  ReaderOrientationPolicy,
  ReaderPageLayout,
  ReaderPageOffset,
  ReaderReadingDirection,
  ReaderSettings,
  ReaderToolbarPosition,
} from './readerCore'

type ReaderSettingsPanelProps = {
  readerAutoScrolling: boolean
  readerIntervalTimeBounds: ReaderIntervalTimeBounds
  readerMode: ReaderMode
  readerPageFlipDurationBounds: ReaderIntervalTimeBounds
  readerSettings: ReaderSettings
  /** R1：方向锁定失败/被系统忽略时的可见降级文案（null = 正常）。 */
  readerOrientationNotice: string | null
  changeReaderMode: (mode: ReaderMode) => void
  changeReaderOrientationPolicy: (policy: ReaderOrientationPolicy) => void
  changeReaderPageFlipDuration: (value: number) => void
  changeReaderPageLayout: (layout: ReaderPageLayout) => void
  changeReaderPageOffset: (offset: ReaderPageOffset) => void
  changeReaderReadingDirection: (direction: ReaderReadingDirection) => void
  changeReaderScrollDragStepPercent: (value: number) => void
  changeReaderScrollIntervalPixel: (value: number) => void
  changeReaderScrollIntervalTime: (value: number) => void
  changeReaderToolbarPosition: (position: ReaderToolbarPosition) => void
  /** R13：页内留白裁剪 / 跨页自动合并的写入回调。
   *  用户已回退这两项的用户可见开关（clip+scale 会拉伸并切画面），故面板不渲染控件；
   *  props 与运行时函数保留，作为后续「只位移不缩放」方案的储备，避免二次改动。 */
  changeReaderTrimMargins?: (value: boolean) => void
  changeReaderMergeSpread?: (value: boolean) => void
  /** R15/R16：中缝间距档位与顶栏自动显隐的写入回调。
   *  可选是因为 ReaderWorkspace（rv-conflict 的文件）尚未透传这两个 prop；
   *  类型加上后我只需在 useMobileAppModel 补两行值即可全链路生效。 */
  changeReaderGutterSpacingSteps?: (steps: number) => void
  /** R16(v20)：顶栏自动隐藏档位滑杆（-1=∞ / 0..5）。 */
  changeReaderChromeHideAfterPages?: (steps: number) => void
  /** R16 交互重置：与顶栏同一个 prop 名（禁止另起 noteReaderChromeInteraction 别名）。
   *  面板内 pointerdown（拖滑杆/连点按钮）→ runtime 重设 3s 自动收起窗口。 */
  onReaderChromeInteraction?: () => void
  /** 图标互斥组与纯图标开关去掉了常驻文字，档位说明改由全局 custom toast 承担
   *  （RVUX004：移动端不靠 hover/title 表达语义）。 */
  showReaderSettingsToast?: (text: string) => void
  toggleReaderAutoScroll: () => void
}

type ReaderSettingsOption<T> = {
  value: T
  label: string
}

type ReaderSettingsOptionRowProps<T> = {
  label: string
  options: ReaderSettingsOption<T>[]
  value: T
  onChange: (value: T) => void
}

// R8：新增分组一律独立成行（PRD 明令不得塞进 .reader-settings-action-grid 的 4 列等分）。
function ReaderSettingsOptionRow<T>({ label, options, value, onChange }: ReaderSettingsOptionRowProps<T>) {
  return (
    <div className="reader-settings-group">
      <span className="reader-settings-group-label">{label}</span>
      <div
        className="reader-settings-group-options"
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((option) => {
          const active = option.value === value
          return (
            <button
              key={String(option.value)}
              className={`reader-settings-option ${active ? 'active' : ''}`}
              onClick={() => onChange(option.value)}
              aria-pressed={active}
            >
              <span>{option.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

const READER_PAGE_LAYOUT_OPTIONS: ReaderSettingsOption<ReaderPageLayout>[] = [
  { value: 'auto', label: '自动' },
  { value: 'single', label: '单页' },
  { value: 'double', label: '双页' },
]

const READER_PAGE_OFFSET_OPTIONS: ReaderSettingsOption<ReaderPageOffset>[] = [
  { value: 0, label: '不纠偏' },
  { value: 1, label: '偏移 1 格' },
]

const READER_ORIENTATION_POLICY_OPTIONS: ReaderSettingsOption<ReaderOrientationPolicy>[] = [
  { value: 'follow', label: '跟随系统' },
  { value: 'lock-portrait', label: '锁竖屏' },
  { value: 'lock-landscape', label: '锁横屏' },
]

/** R16(v20)：滑杆档位 ↔ 存储值映射。滑杆 0..5 = 页数档，6 = ∞（存储 -1）。 */
const READER_CHROME_HIDE_SLIDER_INFINITE = 6

function chromeHideStepsToSlider(steps: number): number {
  return steps === -1 ? READER_CHROME_HIDE_SLIDER_INFINITE : steps
}

function sliderToChromeHideSteps(value: number): number {
  return value >= READER_CHROME_HIDE_SLIDER_INFINITE ? -1 : value
}

/** 档位文案：0..5 显示数字，-1 显示 ∞。 */
function formatReaderChromeHide(steps: number): string {
  return steps === -1 ? '∞' : String(steps)
}

/** R15：滑杆四档的当前档位文案（-1 重叠 / 0 贴合 / 1、2 分离）。 */
const READER_GUTTER_STEP_LABELS: Record<ReaderGutterSpacingSteps, string> = {
  [-1]: '重叠',
  [0]: '贴合',
  [1]: '+1 格',
  [2]: '+2 格',
}

function formatReaderGutterSpacing(steps: ReaderGutterSpacingSteps): string {
  return READER_GUTTER_STEP_LABELS[steps] ?? '贴合'
}

// R13.2/R13.3 的布尔开关已按用户回退（clip+scale 会拉伸并切掉画面）；
// `trimMargins` / `mergeSpread` 字段与 imageTrim 模块保留为后续「只位移不缩放」方案的储备，故此处不再渲染控件。

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function formatReaderIntervalTime(value: number, mode: ReaderMode): string {
  if (mode !== 'page') return `${value} ms`
  const seconds = value / 1000
  return `${Number.isInteger(seconds) ? seconds.toFixed(0) : seconds.toFixed(1)} s`
}

function formatReaderPageFlipDuration(value: number): string {
  const seconds = value / 1000
  return `${Number.isInteger(seconds) ? seconds.toFixed(0) : seconds.toFixed(2).replace(/0$/, '')} s`
}

export function ReaderSettingsPanel({
  readerAutoScrolling,
  readerIntervalTimeBounds,
  readerMode,
  readerPageFlipDurationBounds,
  readerSettings,
  readerOrientationNotice,
  changeReaderMode,
  changeReaderOrientationPolicy,
  changeReaderPageFlipDuration,
  changeReaderPageLayout,
  changeReaderPageOffset,
  changeReaderReadingDirection,
  changeReaderScrollDragStepPercent,
  changeReaderScrollIntervalPixel,
  changeReaderScrollIntervalTime,
  changeReaderToolbarPosition,
  changeReaderGutterSpacingSteps,
  changeReaderChromeHideAfterPages,
  onReaderChromeInteraction,
  showReaderSettingsToast,
  toggleReaderAutoScroll,
}: ReaderSettingsPanelProps) {
  // R13.2/R13.3 的两个回调保留在 props 类型里（渲染层仍可传），但面板已按用户回退不再渲染对应控件。
  const readerIntervalTimeValue = clamp(readerSettings.scrollIntervalTime, readerIntervalTimeBounds.min, readerIntervalTimeBounds.max)
  const autoReaderLabel = readerMode === 'page'
    ? readerAutoScrolling ? '停止翻页' : '自动翻页'
    : readerAutoScrolling ? '停止下滑' : '自动下滑'
  const autoSettingsParametersLabel = readerMode === 'page' ? '自动翻页参数' : '自动滚动参数'
  // R1 判据「禁止静默无效」：降级时选中态必须显示实际生效值（follow），而不是用户点的那档。
  const effectiveOrientationPolicy: ReaderOrientationPolicy = readerOrientationNotice ? 'follow' : readerSettings.orientationPolicy
  // 纯图标控件的可见反馈出口：文字从控件里拿掉后，档位说明必须仍然能被读到（RVUX004）。
  const notifySettingChange = (text: string) => showReaderSettingsToast?.(text)

  return (
    <div
      className="reader-settings-panel"
      role="dialog"
      aria-label="阅读设置"
      // R16：capture 阶段上报交互——面板内拖滑杆/连点按钮期间不断重置 3s 窗口，不会到点收起。
      onPointerDownCapture={() => onReaderChromeInteraction?.()}
    >
      <div className="reader-settings-panel-polygon-wrap" aria-hidden="true">
        <div className="reader-settings-panel-tail-fill" />
        <svg className="reader-settings-panel-polygon" fill="none" viewBox="0 0 16 9">
          <path className="reader-settings-panel-polygon-stroke" d="M0.75 8.5L8 1L15.25 8.5" />
        </svg>
      </div>
      {/* RVSPREAD-R8：滚动容器必须是面板的子层，玻璃箭头留在 panel 根层——否则 scrollport 会把
          绝对定位的 .reader-settings-panel-polygon-wrap（top:-8px）裁掉。 */}
      <div className="reader-settings-panel-scroll">
      <div className="reader-settings-header">
        <div className="reader-settings-heading">
          <Settings className="reader-settings-heading-icon" size={18} aria-hidden="true" />
          <strong>阅读设置</strong>
        </div>
        <div className="reader-settings-logo-slot" aria-hidden="true" />
      </div>

      {/* 工具栏位置 / 阅读模式（+ 翻页模式下的阅读方向）各自组内互斥：图标互斥组，去掉常驻文字，
          改由点击后的 toast 说明当前档位（RVUX004：移动端不靠 hover/title 表达语义）。
          阅读方向只在翻页模式有意义（R11 同款判据），故随 mode 条件渲染。 */}
      <div className="reader-settings-action-grid" aria-label="阅读工具栏与模式">
        <div className="icon-only-switchBtn-group" role="group" aria-label="工具栏位置">
          <button
            type="button"
            className={`icon-only-switchBtn ${readerSettings.toolbarPosition === 'top' ? 'active' : ''}`}
            aria-label="工具栏置顶"
            aria-pressed={readerSettings.toolbarPosition === 'top'}
            onClick={() => {
              if (readerSettings.toolbarPosition === 'top') return
              changeReaderToolbarPosition('top')
              notifySettingChange('工具栏已置顶')
            }}
          >
            <CustomIcon name="toolbarTop" size={20} />
          </button>
          <button
            type="button"
            className={`icon-only-switchBtn ${readerSettings.toolbarPosition === 'bottom' ? 'active' : ''}`}
            aria-label="工具栏置底"
            aria-pressed={readerSettings.toolbarPosition === 'bottom'}
            onClick={() => {
              if (readerSettings.toolbarPosition === 'bottom') return
              changeReaderToolbarPosition('bottom')
              notifySettingChange('工具栏已置底')
            }}
          >
            <CustomIcon name="toolbarTop" className="reader-toolbar-icon-rotated" size={20} />
          </button>
        </div>
        <div className="icon-only-switchBtn-group" role="group" aria-label="阅读模式">
          <button
            type="button"
            className={`icon-only-switchBtn ${readerMode === 'scroll' ? 'active' : ''}`}
            aria-label="滚动模式"
            aria-pressed={readerMode === 'scroll'}
            onClick={() => {
              if (readerMode === 'scroll') return
              changeReaderMode('scroll')
              notifySettingChange('已切换到滚动模式')
            }}
          >
            <CustomIcon name="arrowsVertical" size={20} />
          </button>
          <button
            type="button"
            className={`icon-only-switchBtn ${readerMode === 'page' ? 'active' : ''}`}
            aria-label="翻页模式"
            aria-pressed={readerMode === 'page'}
            onClick={() => {
              if (readerMode === 'page') return
              changeReaderMode('page')
              notifySettingChange('已切换到翻页模式')
            }}
          >
            <CustomIcon name="arrowsHorizontal" size={20} />
          </button>
        </div>
        {readerMode === 'page' && (
          <div className="icon-only-switchBtn-group" role="group" aria-label="阅读方向">
            {/* 图标 = rv-web 进度条的读向标识（nextLeft）：原样指向左（右开/日漫），
                左开时水平镜像指向右，与置顶/置底同款「一式两份镜像」。 */}
            <button
              type="button"
              className={`icon-only-switchBtn ${readerSettings.readingDirection === 'ltr' ? 'active' : ''}`}
              aria-label="左开"
              aria-pressed={readerSettings.readingDirection === 'ltr'}
              onClick={() => {
                if (readerSettings.readingDirection === 'ltr') return
                changeReaderReadingDirection('ltr')
                notifySettingChange('左开')
              }}
            >
              <CustomIcon name="nextLeft" className="reader-direction-icon-mirrored" size={20} />
            </button>
            <button
              type="button"
              className={`icon-only-switchBtn ${readerSettings.readingDirection === 'rtl' ? 'active' : ''}`}
              aria-label="右开（日漫）"
              aria-pressed={readerSettings.readingDirection === 'rtl'}
              onClick={() => {
                if (readerSettings.readingDirection === 'rtl') return
                changeReaderReadingDirection('rtl')
                notifySettingChange('右开（日漫）')
              }}
            >
              <CustomIcon name="nextLeft" size={20} />
            </button>
          </div>
        )}
      </div>

      {/* R11 纠偏：四组布局/方向控件只对翻页模式有意义，滚动模式根本不渲染（不是 display:none）。 */}
      {readerMode === 'page' && (
      <div className="reader-settings-groups" aria-label="翻页布局与方向">
        <ReaderSettingsOptionRow
          label="页面布局"
          options={READER_PAGE_LAYOUT_OPTIONS}
          value={readerSettings.pageLayout}
          onChange={changeReaderPageLayout}
        />
        <ReaderSettingsOptionRow
          label="页序纠偏"
          options={READER_PAGE_OFFSET_OPTIONS}
          value={readerSettings.pageOffset}
          onChange={changeReaderPageOffset}
        />
        <ReaderSettingsOptionRow
          label="方向策略"
          options={READER_ORIENTATION_POLICY_OPTIONS}
          value={effectiveOrientationPolicy}
          onChange={changeReaderOrientationPolicy}
        />
        {/* R15：中缝间距滑杆，四档 -1/0/1/2 → -12/0/12/24px（复用面板既有 .reader-settings-slider）。 */}
        <label className="reader-settings-slider">
          <span className="reader-settings-slider-header">
            <span>中缝间距</span>
            <strong>{formatReaderGutterSpacing(readerSettings.gutterSpacingSteps)}</strong>
          </span>
          <input
            type="range"
            min={-1}
            max={2}
            step={1}
            value={readerSettings.gutterSpacingSteps}
            aria-label="中缝间距"
            onChange={(event) => changeReaderGutterSpacingSteps?.(Number(event.target.value))}
          />
        </label>
        </div>
      )}

      {readerOrientationNotice ? (
        <p className="reader-settings-notice" role="status">{readerOrientationNotice}</p>
      ) : null}

      {/* R16(v20)：顶栏自动隐藏档位（0..5 页/张、∞），滚动/翻页两种模式都可见——共用同一判据。
          滑杆 0..5 直映档位，6 档即 ∞（存储 -1）；默认 0 = 进入即隐藏。 */}
      <div className="reader-settings-groups" aria-label="顶栏显示">
        <label className="reader-settings-slider">
          <span className="reader-settings-slider-header">
            <span>顶栏自动隐藏页数</span>
            <strong>{formatReaderChromeHide(readerSettings.chromeHideAfterPages)}</strong>
          </span>
          <input
            type="range"
            min={0}
            max={6}
            step={1}
            value={chromeHideStepsToSlider(readerSettings.chromeHideAfterPages)}
            aria-label="顶栏自动隐藏页数"
            onChange={(event) => changeReaderChromeHideAfterPages?.(sliderToChromeHideSteps(Number(event.target.value)))}
          />
        </label>
      </div>

      <div className="reader-settings-sliders" aria-label={autoSettingsParametersLabel}>
        {/* 自动下滑/自动翻页改成滑杆行首的纯图标播放键：状态由 Play/Pause 图形 + 选中态表达，
            动作结果由 toast 说明，省掉整行按钮占位（RVUX004）。 */}
        <div className="reader-settings-slider">
          <span className="reader-settings-slider-header">
            <button
              type="button"
              className={`play-icon-only-btn ${readerAutoScrolling ? 'active' : ''}`}
              aria-label={autoReaderLabel}
              aria-pressed={readerAutoScrolling}
              onClick={toggleReaderAutoScroll}
            >
              {readerAutoScrolling ? <Pause size={15} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
            </button>
            <span>自动阅读间隔时间</span>
            <strong>{formatReaderIntervalTime(readerIntervalTimeValue, readerMode)}</strong>
          </span>
          <input
            type="range"
            min={readerIntervalTimeBounds.min}
            max={readerIntervalTimeBounds.max}
            step={readerIntervalTimeBounds.step}
            value={readerIntervalTimeValue}
            aria-label="自动阅读间隔时间"
            onChange={(event) => changeReaderScrollIntervalTime(Number(event.target.value))}
          />
        </div>
        {readerMode === 'scroll' && (
          <label className="reader-settings-slider">
            <span className="reader-settings-slider-header">
              <span>滚动步长</span>
              <strong>{readerSettings.scrollIntervalPixel} px</strong>
            </span>
            <input
              type="range"
              min="1"
              max="40"
              value={readerSettings.scrollIntervalPixel}
              aria-label="滚动步长"
              onChange={(event) => changeReaderScrollIntervalPixel(Number(event.target.value))}
            />
          </label>
        )}
        {readerMode === 'page' && (
          <label className="reader-settings-slider">
            <span className="reader-settings-slider-header">
              <span>翻页动画</span>
              <strong>{formatReaderPageFlipDuration(readerSettings.pageFlipDurationMs)}</strong>
            </span>
            <input
              type="range"
              min={readerPageFlipDurationBounds.min}
              max={readerPageFlipDurationBounds.max}
              step={readerPageFlipDurationBounds.step}
              value={readerSettings.pageFlipDurationMs}
              aria-label="翻页动画时长"
              onChange={(event) => changeReaderPageFlipDuration(Number(event.target.value))}
            />
          </label>
        )}
        {readerMode === 'scroll' && (
          <label className="reader-settings-slider">
            <span className="reader-settings-slider-header">
              <span>悬浮球拖动翻页幅度</span>
              <strong>{readerSettings.scrollDragStepPercent}%</strong>
            </span>
            <input
              type="range"
              min="2"
              max="12"
              step="1"
              value={readerSettings.scrollDragStepPercent}
              aria-label="拖动幅度"
              onChange={(event) => changeReaderScrollDragStepPercent(Number(event.target.value))}
            />
          </label>
        )}
      </div>
      </div>
    </div>
  )
}

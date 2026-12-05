import {reactive, ref} from "vue";
import { defineStore } from 'pinia'
import axios from 'axios'

let _backendUrl = localStorage.getItem('backendUrl') || import.meta.env.LAN_IP
let _listBg = localStorage.getItem('list_bg') || null

// 桌面模式：根据当前访问的 hostname 动态构建后端 URL
function detectDesktopBackendUrl() {
  try {
    const { hostname, port } = window.location
    // 8080 端口是桌面版 Rust webserver，后端在同主机名的 12345 端口
    if (port === '8080') {
      return `http://${hostname}:12345`
    }
  } catch (_) {}
  return null
}

export async function initBackend() {
  // 优先级：localStorage > /api/config 服务端配置 > 桌面模式检测 > 构建时环境变量
  const localUrl = localStorage.getItem('backendUrl');
  const localBg = localStorage.getItem('list_bg');

  if (localUrl) _backendUrl = localUrl;
  if (localBg) _listBg = localBg;

  let serverUrl = null;
  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      const { backendUrl, bgGif } = await res.json();
      serverUrl = backendUrl;
      if (!localUrl && backendUrl) _backendUrl = backendUrl;
      if (!localBg && bgGif) _listBg = bgGif;
    }
  } catch {
    console.warn('获取全局配置失败，使用默认值');
  }

  if (!localUrl && !serverUrl) {
    const desktopUrl = detectDesktopBackendUrl();
    _backendUrl = desktopUrl || import.meta.env.LAN_IP;
  }

  return _backendUrl;
}

// 同步获取后端地址和背景 GIF
export const backend = () => _backendUrl
export const listBg = () => _listBg

// 智能构建 URL：如果已是完整 URL 则直接返回，否则拼接后端地址
export const buildUrl = (path) => {
  if (!path) return ''
  return path.startsWith('http://') || path.startsWith('https://') ? path : _backendUrl + path
}
export let indexPage = ref(1)
export const bookList = reactive({arr: []})
export const filteredBookList = reactive({arr: []})
export let sortVal = ref("")
export let pageSize = 30
export const kemonoData = {
  ArtistsList: reactive({arr: []}),
  BookList: reactive({arr: []})
}

// displaySettings 默认值。读取 localStorage 后必须做字段级 merge（只补缺不覆盖），
// 否则老用户存档缺新键（如 pageLayout/readingDirection）会得到 undefined
const DISPLAY_SETTINGS_DEFAULTS = {
  showSlider: false,
  showNavBtn: true,
  showCenterNextPrev: true,
  readingMode: 'scroll',  // 'scroll' | 'page'
  pageLayout: 'auto',     // 'auto' | 'single' | 'double'（page 布局下生效）
  readingDirection: 'ltr', // 'ltr' | 'rtl'（日漫右开本）
  btnGroupPosition: 'top', // 'top' | 'bottom'
  // 中缝间距档位：-1 重叠 / 0 贴合 / 1、2 分离（每档 READER_GUTTER_STEP_PX 像素）。
  // 语义移植自 rv-app R15（deploy/mobile readerCore.ts）：默认 0 = 贴合 = 现有双页渲染基线
  gutterSpacing: 0
}

/** 中缝间距每档像素。对齐 rv-app READER_GUTTER_STEP_PX（印刷装订缝折算值，常量可调）。 */
export const READER_GUTTER_STEP_PX = 12

/**
 * 中缝间距档位归一化：只接受 -1 / 0 / 1 / 2，其余（越界、小数、字符串、缺失）
 * 一律回落 0（贴合），避免 localStorage 脏数据把中缝推到不可控位置。
 */
export function normalizeGutterSpacing(value) {
  return value === -1 || value === 1 || value === 2 ? value : 0
}

function loadDisplaySettings() {
  const defaults = { ...DISPLAY_SETTINGS_DEFAULTS }
  try {
    // `|| {}` 兜住存档被写成字面量 null 的情况（否则下面取字段会抛，整份存档被丢）
    const saved = JSON.parse(localStorage.getItem('displaySettings') || '{}') || {}
    // 字段级 merge 只补缺不覆盖；中缝间距额外归一化一次，兜住手改存档的脏值
    return { ...defaults, ...saved, gutterSpacing: normalizeGutterSpacing(saved.gutterSpacing) }
  } catch (_) {
    return defaults
  }
}

export const useSettingsStore = defineStore('settings', {
  state: () => ({
    viewSettings: JSON.parse(localStorage.getItem('viewSettings') || JSON.stringify({
      isDark: false,
      isListMode: false,
      isCompleteDel: false,
      isEro: false
    })),
    isSeriesOnly: false,
    displaySettings: loadDisplaySettings(),
    pageRecords: JSON.parse(localStorage.getItem('pageRecords') || '{}'),
    scrollConf: JSON.parse(localStorage.getItem('scrollConf') || JSON.stringify({
      intervalTime: 15,
      intervalPixel: 1
    })),
    sortValue: localStorage.getItem('sortValue') || '',
    customSorts: JSON.parse(localStorage.getItem('customSorts') || '[]'),
    scrollTopRecords: JSON.parse(localStorage.getItem('scrollTopRecords') || '{}'),
    // 每本书「最近读的章节」显式指针（键：lib␟book，值：ep）。
    // 为什么不用 pageRecords 里的 at 猜：老数据大多没有 at，只要有一条被盖了 at
    // 就会被永远当成「最近」——而且「点恢复阅读→进入该章→at 被刷新」会形成自锁死循环。
    lastReadEpRecords: JSON.parse(localStorage.getItem('lastReadEpRecords') || '{}'),
    locks: { config_path: false, book_handle: false, switch_doujin: false, force_rescan: false },
    isPathConfigured: true
  }),
  actions: {
    toggleListMode() {
      this.viewSettings.isListMode = !this.viewSettings.isListMode
      localStorage.setItem('viewSettings', JSON.stringify(this.viewSettings))
    },
    toggleDark() {
      this.viewSettings.isDark = !this.viewSettings.isDark
      localStorage.setItem('viewSettings', JSON.stringify(this.viewSettings))
    },
    toggleSlider(value) {
      this.displaySettings.showSlider = value
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    toggleNavBtn(value) {
      this.displaySettings.showNavBtn = value
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    toggleCenterNextPrev(value) {
      this.displaySettings.showCenterNextPrev = value
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    setReadingMode(mode) {
      this.displaySettings.readingMode = mode
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    setPageLayout(layout) {
      this.displaySettings.pageLayout = layout
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    setReadingDirection(direction) {
      this.displaySettings.readingDirection = direction
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    // 中缝间距档位（-1/0/1/2）：滑杆改即生效、即落 localStorage，与上面几项同口径
    setGutterSpacing(steps) {
      this.displaySettings.gutterSpacing = normalizeGutterSpacing(steps)
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    setBtnGroupPosition(position) {
      this.displaySettings.btnGroupPosition = position
      localStorage.setItem('displaySettings', JSON.stringify(this.displaySettings))
    },
    // page 记录统一存 { v:2, page, pageTotal }；v1 旧数据是纯数字（图索引），
    // 读取侧负责映射，这里只做存储
    savePageRecord(bookName, page, pageTotal) {
      this.pageRecords[bookName] = { v: 2, page, pageTotal }
      localStorage.setItem('pageRecords', JSON.stringify(this.pageRecords))
    },
    getPageRecord(bookName) {
      return this.pageRecords[bookName]
    },
    setSortValue(value) {
      this.sortValue = value
      localStorage.setItem('sortValue', value)
    },
    addCustomSort(sort) {
      this.customSorts.push(sort)
      localStorage.setItem('customSorts', JSON.stringify(this.customSorts))
    },
    toggleDeleteMode() {
      this.viewSettings.isCompleteDel = !this.viewSettings.isCompleteDel
      localStorage.setItem('viewSettings', JSON.stringify(this.viewSettings))
    },
    toggle18Mode() {
      this.viewSettings.isEro = !this.viewSettings.isEro
      localStorage.setItem('viewSettings', JSON.stringify(this.viewSettings))
    },
    setSeriesOnly(value) {
      this.isSeriesOnly = value
    },
    saveScrollTopRecord(bookName, page) {
      this.scrollTopRecords[bookName] = page
      localStorage.setItem('scrollTopRecords', JSON.stringify(this.scrollTopRecords))
    },
    getScrollTopRecord(bookName) {
      return this.scrollTopRecords[bookName] || 0
    },
    setScrollConf(intervalTime, intervalPixel) {
      this.scrollConf.intervalTime = intervalTime
      this.scrollConf.intervalPixel = intervalPixel
      localStorage.setItem('scrollConf', JSON.stringify(this.scrollConf))
    },
    async fetchLocks() {
      try {
        const res = await axios.get(backend() + '/root/locks')
        this.locks = res.data
      } catch (e) {
        console.error('获取锁状态失败', e)
      }
    },
    setLocks(locks) {
      this.locks = { ...this.locks, ...locks }
    },
    setPathConfigured(value) {
      this.isPathConfigured = !!value
    }
  }
})
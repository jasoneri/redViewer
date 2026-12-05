<template>
  <el-container>
    <el-header v-if="btnGroupPosition === 'top'" height="5vh" :style="`min-height: 40px`" v-show="showBtn">
      <el-button-group style="width: 100%; height: 100%;" id="top-btn-group">
        <TopBtnGroupOfBook :nextBook="nextBook" :previousBook="previousBook" :back-to="backTo"
                           :on-open-settings="openSettings" />
      </el-button-group>
    </el-header>
    <el-main id="main">
      <!-- 滚动模式：虚拟列表 + 原生细滚动条（reader-perf-plan-ui4.md P0-A/P0-B） -->
      <template v-if="readingMode === 'scroll'">
        <VirtualScrollReader
          ref="scrollRef"
          :style="{ height: showBtn ? '90vh' : '95vh' }"
          :imgUrls="imgUrls.arr"
          :restore-page="restorePage"
          :restore-px="restorePx"
          :restore-px-width="restorePxWidth"
          @scroll="handleRealScroll"
          @pageChange="onScrollPageChange"
          @imagesettled="onImagesSettled"
          @centerTap="openSettings"
        />
        <el-empty class="custom-empty" v-if="imgUrls.arr.length===0"
          image="/empty.png" :description="errorText" />
        <topBottom v-if="settingsStore.displaySettings.showNavBtn" :scrollbarRef="scrollShim" />
        <!-- 滚动模式滑块（进度自动记录于退出/切页，无需手动按钮） -->
        <div v-if="settingsStore.displaySettings.showSlider" class="slider-container"
             :class="{ 'is-docked': btnGroupPosition === 'bottom' }" @click.stop>
          <el-slider
            v-model="currScrollTop"
            :max="maxScrollHeight"
            :show-tooltip="false"
            @input="inputSlider"
            @change="flushProgress"
          />
        </div>
      </template>
      
      <!-- 翻页模式 -->
      <PageReader
        v-else
        :imgUrls="imgUrls.arr"
        :bookName="route.query.book"
        :ep="route.query.ep || ''"
        :class="{ 'page-reader-fullscreen': !showBtn }"
        @pageChange="onReaderPageChange"
        @centerTap="openSettings"
        @showBtnChange="(v) => showBtn = v"
      />

      <!-- 中央设置对话框（reader-polish.md §1）：手势点中央带 / 右上齿轮，同一个入口 -->
      <ReaderSettingsDialog
        v-model:visible="settingsVisible"
        :book="route.query.book || ''"
        :ep="route.query.ep || ''"
        :back-to="backTo"
        @open-scroll-speed="scrollSpeedVisible = true"
        @clear-record="onClearRecord"
        @back="goBack"
      />
      <ScrollSpeedDialog v-model:visible="scrollSpeedVisible" />
      
      <div v-show="showBtn">
        <bookHandleBtn
            :retainCallBack="retainCallBack" :removeCallBack="removeCallBack" :delCallBack="delCallBack"
            :bookName="route.query.book" :epName="route.query.ep" :bookHandlePath="'/comic/handle'" :verticalMode="true"
        />
      </div>
    </el-main>
    <el-footer v-if="btnGroupPosition === 'bottom'" height="5vh" :style="`min-height: 40px`" v-show="showBtn">
      <el-button-group style="width: 100%; height: 100%;" id="bottom-btn-group">
        <TopBtnGroupOfBook :nextBook="nextBook" :previousBook="previousBook" :back-to="backTo"
                           :on-open-settings="openSettings" />
      </el-button-group>
    </el-footer>
  </el-container>
</template>

<script setup>
    import {backend,bookList,filteredBookList,buildUrl} from '@/static/store.js'
    import axios from 'axios'
    import {useRoute,useRouter} from 'vue-router'
    import {reactive,markRaw,computed,ref} from "vue"
    import {ElMessageBox} from 'element-plus'
    import bookHandleBtn from '@/components/bookHandleBtn.vue'
    import {Delete, Finished, Warning,} from "@element-plus/icons-vue"
    import topBottom from '@/components/topBottom.vue'
    import TopBtnGroupOfBook from '@/components/TopBtnGroupOfBook.vue'
    import PageReader from '@/components/func/PageReader.vue'
    import VirtualScrollReader from '@/components/func/VirtualScrollReader.vue'
    import ReaderSettingsDialog from '@/components/func/ReaderSettingsDialog.vue'
    import ScrollSpeedDialog from '@/components/func/ScrollSpeedDialog.vue'
    import { readProgress, writeProgress, clearProgress, createProgressRecorder, recordLastReadEpisode } from '@/components/func/readingProgress.js'

import {onMounted, onBeforeUnmount, nextTick, watch} from "vue";
import { ElMessage } from 'element-plus'
import { useSettingsStore } from '@/static/store'
const settingsStore = useSettingsStore()
const imageContainer = ref(null) // 引用图片容器
const maxScrollHeight = ref(0)   // 最大滚动高度

    const route = useRoute()
    const router = useRouter()
    const imgUrls = reactive({arr:[]})
    const loadedImages = ref(0)
    const totalImages = ref(0)
    const currScrollTop = ref(0)
    const scrollbarRef = ref(null)
    const showBtn = ref(true)
    const btnShowThreshold = 0.15
    const errorText = computed(() => '已经说过没图片了！..')
    const readingMode = computed(() => settingsStore.displaySettings.readingMode || 'scroll')
    const btnGroupPosition = computed(() => settingsStore.displaySettings.btnGroupPosition || 'top')

    // ---------- 中央设置对话框（reader-polish.md §1）：两条入口 → 同一 dialog ----------
    const settingsVisible = ref(false)
    const scrollSpeedVisible = ref(false)
    // 打开前先落一次进度，避免改设置过程中途退出丢掉当前位置
    const openSettings = () => {
      flushProgress()
      settingsVisible.value = true
    }
    const onClearRecord = ({ book }) => {
      clearProgress(settingsStore, book, route.query.ep || '')
      ElMessage.success('已清除本书记录')
    }

    // ---------- 进度自动记录（reader-polish.md P1-C） ----------
    // 单一写入入口 + 800ms 防抖静默落盘；导航/删书/关闭页面前 flush，任何动作后都已记录。
    //
    // 为什么不直接用 route.query：onBeforeUnmount 触发时路由**已经**是下一跳（/ep_list），
    // 此时 route.query.ep 为空，本次会话的页码会被写进「整本裸键」(lib␟book␟)，
    // 而裸键的 at 最新会顶掉真正的最近章节，让 ep_list 的恢复阅读永远退回第一话。
    // 因此用「本组件最近一次看到的 book/ep」——只在阅读页自己身上变化，不跟随离场路由。
    const progressBookKey = ref(route.query.book || '')
    const progressEpKey = ref(route.query.ep || '')
    watch(
      () => [route.query.book, route.query.ep],
      ([book, ep]) => {
        // 仅当仍停留在阅读页时才更新（离开时 query 会变成下一跳的参数）
        if (route.path !== '/book') return
        progressBookKey.value = book || ''
        progressEpKey.value = ep || ''
      }
    )
    const progressRecorder = createProgressRecorder(
      settingsStore,
      () => progressBookKey.value,
      () => progressEpKey.value,
      800
    )
    // 打开章节 = 正在读这一话：进入时就记「最近读章节」指针。
    // 为什么不能只靠退出时的 flush：flush 要求 pageTotal > 0，图片还没加载完就离开时
    // 根本没有页数，指针永远不更新，恢复阅读按钮就锁死在旧章节上（永远第01話的成因之一）。
    const markChapterOpened = () => {
      if (progressBookKey.value && progressEpKey.value) {
        recordLastReadEpisode(settingsStore, progressBookKey.value, progressEpKey.value)
      }
    }
    markChapterOpened()
    watch(() => [progressBookKey.value, progressEpKey.value], markChapterOpened)
    // 滚动模式的当前页（页语义，由虚拟列表上报）
    const scrollPage = ref(0)
    const scrollTotal = ref(0)
    // 滚动模式的像素提示：页语义是权威字段，px 只用来精确还原（估算高累积漂移的兜底）
    const scrollPx = ref(0)
    const scrollPxWidth = ref(0)
    const flushProgress = () => {
      if (readingMode.value === 'page') {
        if (readerPageTotal.value > 0) progressRecorder.push(readerPage.value, readerPageTotal.value)
      } else {
        // 卸载/关页面这一刻，rAF 上报的 ref 可能还是上一帧的旧值 —— 直接向组件要实时快照。
        // 这就是「滚到某处立刻关页」也能落对位置的原因（实测 120000 → 重开还原）。
        const snap = scrollRef.value && scrollRef.value.snapshot ? scrollRef.value.snapshot() : null
        const page = snap ? snap.page : scrollPage.value
        const total = snap ? snap.pageTotal : scrollTotal.value
        if (total > 0) {
          const px = snap ? snap.scrollTop : scrollPx.value
          const w = (snap ? snap.contentWidth : scrollPxWidth.value) || 0
          progressRecorder.push(page, total, { px: Math.round(px), w: Math.round(w) })
        }
      }
      progressRecorder.flush()
    }
    // 关页面/切后台也落一次：不依赖用户点任何按钮
    let readerUnmounted = false
    const onPageHide = () => {
      if (!readerUnmounted) flushProgress()
    }
    const onVisibilityChange = () => {
      if (!readerUnmounted && document.visibilityState === 'hidden') onPageHide()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', onPageHide)
      window.addEventListener('pagehide', onPageHide)
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    onBeforeUnmount(() => {
      flushProgress()
      readerUnmounted = true
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', onPageHide)
        window.removeEventListener('pagehide', onPageHide)
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    })

    // ---------- 滚动模式：虚拟列表接线（reader-perf-plan-ui4.md P0-A/P0-B） ----------
    const scrollRef = ref(null)
    // topBottom 只用到 setScrollTop / wrapRef，用适配器零改动复用它
    const scrollShim = {
      get wrapRef() { return scrollRef.value?.getWrapEl() || null },
      setScrollTop: (v) => scrollRef.value?.setScrollTop(v)
    }
    // 还原目标：页语义（v2）优先按页索引还原，v1 旧记录是图索引，同样按索引用
    const restoreRecord = computed(() => readProgress(settingsStore, route.query.book || '', route.query.ep || ''))
    const restorePage = computed(() => {
      const rec = restoreRecord.value
      if (rec == null) return 0
      if (typeof rec === 'number') return Math.max(0, rec)
      const page = Number(rec.page) || 0
      // 对齐约束③：越界记录丢弃，宁可从第一页读也不落到空白
      if (rec.pageTotal && page >= rec.pageTotal) return 0
      return Math.max(0, page)
    })
    // 像素提示只在「记录时的内容宽 == 当前内容宽」时生效（组件内部再校验一次）
    const restorePx = computed(() => Number(restoreRecord.value?.px) || 0)
    const restorePxWidth = computed(() => Number(restoreRecord.value?.w) || 0)
    const handleRealScroll = ({ scrollTop, maxScrollTop, contentWidth }) => {
      currScrollTop.value = scrollTop
      maxScrollHeight.value = maxScrollTop
      scrollPx.value = scrollTop
      if (contentWidth) scrollPxWidth.value = contentWidth
      const thresholdVal = maxScrollTop * btnShowThreshold
      showBtn.value =
        scrollTop <= thresholdVal ||
        scrollTop >= maxScrollTop - thresholdVal
    }
    const inputSlider = (scrollTopVal) => {
      scrollRef.value?.setScrollTop(scrollTopVal)
    }
    const onScrollPageChange = (page, total) => {
      // total=0 是虚拟列表还没布局完的首个空上报：不能拿它写存档，
      // 否则打开即把上次读到的页覆盖成第 0 页（还原看起来「失效」）
      if (!total) return
      scrollPage.value = page
      scrollTotal.value = total
      // 滚动即自动记录（防抖落盘），不再需要用户点「记录当前页」
      progressRecorder.push(page, total,
        { px: Math.round(currScrollTop.value), w: Math.round(scrollPxWidth.value) })
    }
    const onImagesSettled = (loaded, total) => {
      loadedImages.value = loaded
      if (total) totalImages.value = total
    }

    // 信息架构（menu-ia-audit.md P0-3）：带 ep 进来返回章节列表，否则回书库；不再裸 router.back()
    const backTo = computed(() => route.query.ep ? { path: '/ep_list', query: { book: route.query.book } } : { path: '/' })
    // 设置面板「返回上级」：退出前先落进度（与顶部返回钮同语义）
    const goBack = () => router.push(backTo.value)

    const getBook = async(book, ep, callBack) => {
      const params = ep ? { ep } : {};
      await axios.get(backend() + '/comic/' + encodeURIComponent(book), { params })
        .then(res => {
          let result = res.data.map((_) => buildUrl(_));
          totalImages.value = result.length
          loadedImages.value = 0
          callBack(result)
        })
        .catch(function (error) {
          console.log(error);
        })
    }
    // 当前书籍对象
    const currentBook = computed(() => {
      return filteredBookList.arr.find(item => item.book === route.query.book)
    });
    // 当前章节索引（有章节时）
    const currentEpIndex = computed(() => {
      if (!route.query.ep || !currentBook.value?.eps) return -1
      return currentBook.value.eps.findIndex(e => e.ep === route.query.ep)
    });
    // 无章节书籍列表
    const singlesOnly = computed(() => {
      return filteredBookList.arr.filter(item => !item.eps)
    });
    // 当前书籍在无章节列表中的索引
    const singleIndex = computed(() => {
      return singlesOnly.value.findIndex(item => item.book === route.query.book)
    });
    
    const init = () => {
      const book = route.query.book
      const ep = route.query.ep || null
      getBook(book, ep, callBack)
      function callBack(data){
        imgUrls.arr = data
      }
    }
    init()
    function triggerInit(book, ep = null){
      // 换书/换章前先落当前进度：任何导航动作都自动记录（reader-polish.md P1-C）
      flushProgress()
      imgUrls.arr = []
      const query = ep ? { book, ep } : { book }
      router.replace({path:'/book', query})
      getBook(book, ep, (data) => { imgUrls.arr = data })
    }
    function previousBook(){
      const ep = route.query.ep
      if (ep && currentBook.value?.eps) {
        // 有章节：在同系列章节中导航
        const prevIdx = currentEpIndex.value - 1
        if (prevIdx >= 0) {
          triggerInit(route.query.book, currentBook.value.eps[prevIdx].ep)
        }
      } else {
        // 无章节：在无章节书籍中导航
        const prevIdx = singleIndex.value - 1
        if (prevIdx >= 0) {
          triggerInit(singlesOnly.value[prevIdx].book)
        }
      }
    }
    function nextBook(){
      const ep = route.query.ep
      if (ep && currentBook.value?.eps) {
        // 有章节：在同系列章节中导航
        const nextIdx = currentEpIndex.value + 1
        if (nextIdx < currentBook.value.eps.length) {
          triggerInit(route.query.book, currentBook.value.eps[nextIdx].ep)
        }
      } else {
        // 无章节：在无章节书籍中导航
        const nextIdx = singleIndex.value + 1
        if (nextIdx < singlesOnly.value.length) {
          triggerInit(singlesOnly.value[nextIdx].book)
        }
      }
    }

    // 保存操作前的导航目标
    const savedNextBook = ref(null)
    const savedPrevBook = ref(null)
    
    function saveNavTargets() {
      const ep = route.query.ep
      if (ep && currentBook.value?.eps) {
        const idx = currentEpIndex.value
        savedPrevBook.value = idx > 0 ? { book: route.query.book, ep: currentBook.value.eps[idx - 1].ep } : null
        savedNextBook.value = idx < currentBook.value.eps.length - 1 ? { book: route.query.book, ep: currentBook.value.eps[idx + 1].ep } : null
      } else {
        const idx = singleIndex.value
        savedPrevBook.value = idx > 0 ? { book: singlesOnly.value[idx - 1].book } : null
        savedNextBook.value = idx < singlesOnly.value.length - 1 ? { book: singlesOnly.value[idx + 1].book } : null
      }
    }
    
    function removeFromList() {
      saveNavTargets()
      const ep = route.query.ep
      if (ep && currentBook.value?.eps) {
        const idx = currentBook.value.eps.findIndex(e => e.ep === ep)
        if (idx !== -1) currentBook.value.eps.splice(idx, 1)
      } else {
        const idx = filteredBookList.arr.findIndex(b => b.book === route.query.book)
        if (idx !== -1) filteredBookList.arr.splice(idx, 1)
      }
    }
    function retainCallBack(done, path) {flushProgress(); removeFromList(); MsgOpen(done, Finished, 'success', path)}
    function removeCallBack(done, path) {flushProgress(); removeFromList(); MsgOpen(done, Warning, 'warning', path)}
    function delCallBack(done, path) {
      // 删书：先落一次进度再清记录（顺序不能反，否则清理会被随后的 flush 写回来）
      flushProgress()
      clearProgress(settingsStore, route.query.book || '', route.query.ep || '')
      removeFromList()
      MsgOpen(done, Delete, 'error', path)
    }
    const MsgOpen = (handle, _ico, _type, book) => {
      function back_index(){flushProgress(); router.push(backTo.value)}
      function goNext() {
        if (savedNextBook.value) {
          triggerInit(savedNextBook.value.book, savedNextBook.value.ep)
        }
      }
      function goPrev() {
        if (savedPrevBook.value) {
          triggerInit(savedPrevBook.value.book, savedPrevBook.value.ep)
        }
      }
      ElMessageBox.confirm(
        book,
        handle + ' (点消息框右上x返回目录)',
        {
          distinguishCancelAndClose: true,
          confirmButtonText: '下一排序',
          cancelButtonText: '上一排序',
          center: true,
          type: _type,
          icon: markRaw(_ico),
        }
      )
      .then(() => {
        goNext()
      })
      .catch((action) => {
        const catch_func = action === 'cancel' ? goPrev : back_index;
        catch_func();
      })
    }

// ---------- 翻页模式进度上报（喂给上面的 progressRecorder） ----------
// 翻页模式的当前页/总页数来自 PageReader 的 pageChange（页语义，双页模式下也是页数）
const readerPage = ref(0)
const readerPageTotal = ref(0)
const onReaderPageChange = (page, total) => {
  readerPage.value = page
  readerPageTotal.value = total
  // 翻页即自动记录（防抖），与滚动模式共用同一写入口
  if (total > 0) progressRecorder.push(page, total)
}

// 滑块开关不再需要「重建全部图片」：虚拟列表让懒加载与滑块彻底解耦
// （旧实现在这里把 imgUrls.arr 整体重建一次，217 页时会重新发 219 个请求）
watch(() => settingsStore.displaySettings.showSlider, () => {
  nextTick(() => scrollRef.value?.refresh())
})
</script>

<style lang="scss" scoped>
  @use '@/styles/book.scss';
  @use '@/styles/empty.scss';
  @use '@/styles/reader-slider' as readerSlider;

  /* 与翻页模式滑块共用容器契约（一律半透明衬底 + 工具栏置底抬高）：styles/_reader-slider.scss */
  .slider-container {
    @include readerSlider.reader-slider-container;
    /* 滚动模式特有：极薄衬底条（翻页模式是完整胶囊） */
    max-height: 3px;
  }

  .edit-pen {
    cursor: pointer;
    padding: 5px;
    background: #0000003b;
    border-radius: 50%;
    box-shadow: 0 2px 4px rgba(255, 255, 255, 0.599);
    transition: all 0.3s;
  }

  .edit-pen:hover {
    transform: scale(1.1);
  }

  :deep(.el-slider) {
    width: 100%;
  }

  // 翻页模式非全屏：保持在容器内居中
  :deep(.page-reader) {
    height: 90vh;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .page-reader-fullscreen {
    position: fixed !important;
    top: 0;
    left: 0;
    width: 100vw !important;
    height: 100vh !important;
    z-index: 1000;
  }
</style>

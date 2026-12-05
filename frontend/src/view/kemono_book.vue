<template>
  <el-container>
    <el-header v-if="btnGroupPosition === 'top'" height="5vh" :style="`min-height: 40px`" v-show="showBtn">
      <el-button-group style="width: 100%; height: 100%;" id="top-btn-group">
        <TopBtnGroupOfBook :nextBook="nextBook" :previousBook="previousBook" :back-to="backTo"
                           :on-open-settings="openSettings" />
      </el-button-group>
    </el-header>
    <el-main class="demo-image__lazy" style="height: 100%">
        <PageBreadcrumb :items="breadcrumbItems" />

        <!-- 滚动模式：虚拟列表 + 原生细滚动条（缺口 C：与 /book 同一新阅读链） -->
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
            @centerTap="openSettings"
          />
          <el-empty class="custom-empty" v-if="imgUrls.arr.length===0"
            image="/empty.png" description="没有图片（kemono 源未配置或已失效）" />
          <topBottom v-if="settingsStore.displaySettings.showNavBtn" :scrollbarRef="scrollShim" />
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
          @pageChange="onReaderPageChange"
          @centerTap="openSettings"
          @showBtnChange="(v) => showBtn = v"
        />

        <!-- 中央设置对话框：点屏幕中央 / 右上齿轮，同一个入口（与 /book 一致） -->
        <ReaderSettingsDialog
          v-model:visible="settingsVisible"
          :book="route.query.book || ''"
          :ep="''"
          :back-to="backTo"
          @open-scroll-speed="scrollSpeedVisible = true"
          @clear-record="onClearRecord"
          @back="goBack"
        />
        <ScrollSpeedDialog v-model:visible="scrollSpeedVisible" />

        <div v-show="showBtn">
          <bookHandleBtn
              :retainCallBack="retainCallBack" :removeCallBack="removeCallBack" :delCallBack="delCallBack" :bookName="route.query.book" :bookHandlePath="'/kemono/handle'" :handleApiBodyExtra="{u_s: route.query.u_s}" :verticalMode="true"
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
    import {backend,kemonoData} from '@/static/store.js'
    import { useSettingsStore } from '@/static/store'
    import axios from 'axios'
    import {useRoute,useRouter} from 'vue-router'
    import {reactive,markRaw,computed,ref,onBeforeUnmount} from "vue";
    import {ElMessageBox, ElMessage} from 'element-plus'
    import bookHandleBtn from '@/components/bookHandleBtn.vue'
    import {Delete,Finished,Warning} from "@element-plus/icons-vue"
    import topBottom from '@/components/topBottom.vue'
    import TopBtnGroupOfBook from "@/components/TopBtnGroupOfBook.vue"
    import PageBreadcrumb from '@/components/PageBreadcrumb.vue'
    import VirtualScrollReader from '@/components/func/VirtualScrollReader.vue'
    import PageReader from '@/components/func/PageReader.vue'
    import ReaderSettingsDialog from '@/components/func/ReaderSettingsDialog.vue'
    import ScrollSpeedDialog from '@/components/func/ScrollSpeedDialog.vue'
    import { readProgress, clearProgress, createProgressRecorder } from '@/components/func/readingProgress.js'

    const route = useRoute()
    const router = useRouter()
    const settingsStore = useSettingsStore()
    const imgUrls = reactive({arr:[]})
    const u_s = computed(() => route.query.u_s)
    const showBtn = ref(true)
    const readingMode = computed(() => settingsStore.displaySettings.readingMode || 'scroll')
    const btnGroupPosition = computed(() => settingsStore.displaySettings.btnGroupPosition || 'top')

    // 信息架构（menu-ia-audit.md P0-3/P1-1）：返回与面包屑去显式父级，不再依赖 router.back()
    const backTo = computed(() => ({ path: '/kemono_books_list', query: u_s.value ? { u_s: u_s.value } : {} }))
    // 设置面板「返回上级」：与顶部返回钮同语义（router.push 显式父级）
    const goBack = () => router.push(backTo.value)
    const breadcrumbItems = computed(() => {
      const items = [
        { label: '书库', to: { path: '/' } },
        { label: 'Kemono', to: { path: '/kemono' } },
        { label: route.query.u_s || 'Kemono 作品', to: { path: '/kemono_books_list', query: u_s.value ? { u_s: u_s.value } : {} } },
      ]
      if (route.query.book) items.push({ label: route.query.book })
      return items
    })

    // ---------- 中央设置对话框：两条入口同一 dialog ----------
    const settingsVisible = ref(false)
    const scrollSpeedVisible = ref(false)
    const openSettings = () => {
      flushProgress()
      settingsVisible.value = true
    }
    const onClearRecord = ({ book }) => {
      clearProgress(settingsStore, book, '')
      ElMessage.success('已清除本书记录')
    }

    // ---------- 进度自动记录（与 /book 同一链路；kemono 无章节，键就是书名） ----------
    const progressRecorder = createProgressRecorder(
      settingsStore,
      () => route.query.book || '',
      () => '',
      800
    )
    const scrollRef = ref(null)
    const scrollPage = ref(0)
    const scrollTotal = ref(0)
    const scrollPx = ref(0)
    const scrollPxWidth = ref(0)
    const currScrollTop = ref(0)
    const maxScrollHeight = ref(0)
    const readerPage = ref(0)
    const readerPageTotal = ref(0)
    // topBottom 只用 setScrollTop / wrapRef，适配器零改动复用
    const scrollShim = {
      get wrapRef() { return scrollRef.value?.getWrapEl() || null },
      setScrollTop: (v) => scrollRef.value?.setScrollTop(v)
    }
    const flushProgress = () => {
      if (readingMode.value === 'page') {
        if (readerPageTotal.value > 0) progressRecorder.push(readerPage.value, readerPageTotal.value)
      } else {
        // 卸载一刻 rAF 上报的 ref 可能是旧值，直接向组件要实时快照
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

    const restoreRecord = computed(() => readProgress(settingsStore, route.query.book || '', ''))
    const restorePage = computed(() => {
      const rec = restoreRecord.value
      if (rec == null) return 0
      if (typeof rec === 'number') return Math.max(0, rec)
      const page = Number(rec.page) || 0
      if (rec.pageTotal && page >= rec.pageTotal) return 0
      return Math.max(0, page)
    })
    const restorePx = computed(() => Number(restoreRecord.value?.px) || 0)
    const restorePxWidth = computed(() => Number(restoreRecord.value?.w) || 0)

    const handleRealScroll = ({ scrollTop, maxScrollTop, contentWidth }) => {
      currScrollTop.value = scrollTop
      maxScrollHeight.value = maxScrollTop
      scrollPx.value = scrollTop
      if (contentWidth) scrollPxWidth.value = contentWidth
      const thresholdVal = maxScrollTop * 0.15
      showBtn.value = scrollTop <= thresholdVal || scrollTop >= maxScrollTop - thresholdVal
    }
    const inputSlider = (scrollTopVal) => { scrollRef.value?.setScrollTop(scrollTopVal) }
    const onScrollPageChange = (page, total) => {
      // total=0 是虚拟列表未布局完的首个空上报，不能写存档
      if (!total) return
      scrollPage.value = page
      scrollTotal.value = total
      progressRecorder.push(page, total,
        { px: Math.round(currScrollTop.value), w: Math.round(scrollPxWidth.value) })
    }
    const onReaderPageChange = (page, pageTotal) => {
      if (!pageTotal) return
      readerPage.value = page
      readerPageTotal.value = pageTotal
      progressRecorder.push(page, pageTotal)
    }

    const getBook = async(book, callBack) => {
      const params = {u_s: u_s.value, book: book};
      await axios.get(backend() + '/kemono/book/', {params})
        .then(res => {
          let result = res.data.map((_) => {
            return backend() + _
          });
          callBack(result)
        })
        .catch(function (error) {
          console.log(error);
        })
    }
    const bookIndex = computed(() => {
      return kemonoData.BookList.arr.findIndex(item => item.book === route.query.book)
    });
    const init = (_book) => {
      getBook(_book, callBack)
      function callBack(data){
        imgUrls.arr = data
      }
    }
    init(route.query.book)
    function triggerInit(_book){
      // 换书前先落当前进度：导航动作自动记录（与 /book 同语义）
      flushProgress()
      imgUrls.arr = []
      router.replace({path:'kemono_book',query:{u_s: u_s.value, book:_book}})
      init(_book)
    }
    function previousBook(){
      const idx = bookIndex.value - 1
      if (idx >= 0 && idx < kemonoData.BookList.arr.length) triggerInit(kemonoData.BookList.arr[idx].book)
    }
    function nextBook(){
      const idx = bookIndex.value + 1
      if (idx >= 0 && idx < kemonoData.BookList.arr.length) triggerInit(kemonoData.BookList.arr[idx].book)
    }

    function retainCallBack(done, path) {flushProgress(); MsgOpen(done, Finished, path)}
    function removeCallBack(done, path) {flushProgress(); MsgOpen(done, Warning, path)}
    function delCallBack(done, path) {
      // 删书：先落进度再清记录（顺序不能反，否则清理会被随后的 flush 写回来）
      flushProgress()
      clearProgress(settingsStore, route.query.book || '', '')
      removeFromList()
      MsgOpen(done, Delete, path)
    }
    function removeFromList() {
      const idx = kemonoData.BookList.arr.findIndex(b => b.book === route.query.book)
      if (idx !== -1) kemonoData.BookList.arr.splice(idx, 1)
    }
    const MsgOpen = (handle, _ico, book) => {
      function back_index(){flushProgress(); router.push(backTo.value)}
      ElMessageBox.confirm(
        book,
        handle + ' (点消息框右上x返回目录)',
        {
          distinguishCancelAndClose: true,
          confirmButtonText: '下一排序',
          cancelButtonText: '上一排序',
          center: true,
          icon: markRaw(_ico),
        }
      )
      .then(() => {
        nextBook()
      })
      .catch((action) => {
        const catch_func = action === 'cancel' ? previousBook : back_index;
        catch_func();
      })
    }
</script>

<style lang="scss" scoped>
  @use '@/styles/book.scss';
  @use '@/styles/reader-slider' as readerSlider;

  /* 与翻页模式滑块共用容器契约（一律半透明衬底 + 工具栏置底抬高）：styles/_reader-slider.scss */
  .slider-container {
    @include readerSlider.reader-slider-container;
    /* 滚动模式特有：极薄衬底条（翻页模式是完整胶囊） */
    max-height: 3px;
  }
</style>

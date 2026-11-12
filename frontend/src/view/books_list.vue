<template>
    <el-container class="books-list-container">
      <el-header height="5vh" :style="`min-height: 40px`">
        <TopBtnGroup :reload="reload" :items="bookList" :filtered-items="filteredBookList"
                     :handle-filter="handleFilter" :keywords_list="keywords_list" v-model="isListMode" @send_sort="sv_sort" @switchEro="handleswitchEro"/>
      </el-header>
      <el-main>
        <PageBreadcrumb :items="breadcrumbItems">
          <template #leading>
            <NavMenuButton />
          </template>
        </PageBreadcrumb>
        <el-empty v-if="bookList.arr.length===0"
            :image="apiErr?`/empty.png`:`/empty_list.png`" :description="apiErr?backendErrText:emptyListText" />
        <!-- 筛选空结果（含 CGS 深链 /?q=&auto=1 未命中）：给「回到全部」引导，一键清筛选恢复全列表 -->
        <el-empty v-else-if="!apiErr && !filteredBookList.arr.length" class="filter-empty"
            :image="`/empty_list.png`"
            :description="`没有匹配 「${filterKeyword}」 的书籍`">
          <el-button size="large" @click="clearFilter">回到全部</el-button>
        </el-empty>
        <el-scrollbar ref="scrollbarRef">
          <div class="demo-pagination-block">
            <el-pagination
              v-model:current-page="indexPage"
              :page-size="pageSize" :total="bookTotal"
              layout="prev, pager, next, jumper"
            />
          </div>
          <!-- 列表视图 -->
          <div v-if="isListMode" class="list-container">
            <ProtectedGif
              v-if="list_bg" :src="list_bg" class="background-gif" alt=""
            />
          <el-table :data="pagedBook" class="content-table">
            <el-table-column prop="book" label="Book" >
              <template v-slot="{ row: item }">
                <el-space wrap :size="'small'">
                  <el-button v-if="!item.eps" type="info" style="width: 20%;height: 100%;" @click="setFilter(item.book)">
                    <el-icon size="large"><Filter /></el-icon>
                  </el-button>
                  <el-button-group v-if="!item.eps">
                    <bookHandleBtn :retainCallBack="retainCallBack" :removeCallBack="removeCallBack" :delCallBack="delCallBack"
                                   :bookName="item.book" :bookHandlePath="'/comic/handle'" />
                  </el-button-group>
                  <span v-else class="eps-badge">
                    <EpisodesIcon />
                    {{ item.eps.length }} Episodes
                  </span>
                  <router-link :style="`font-size: var(--el-font-size-extra-large)`"
                               :to="item.eps ? { path: '/ep_list', query: { book: item.book }} : { path: '/book', query: { book: item.book }}">
                    {{ item.book }}
                  </router-link>
                </el-space>
              </template>
            </el-table-column>
          </el-table>
          </div>
          <!-- 网格视图 -->
          <div v-else class="grid-container">
            <ProtectedGif
              v-if="list_bg" :src="list_bg" class="background-gif" alt=""
            />
            <el-row :gutter="20" class="content-row">
              <el-col v-for="item in pagedBook" :key="item.book" :span="4" :xs="8" :sm="8" :md="6" :lg="4">
                <el-card :body-style="{ padding: '0px' }" class="book-card">
                  <router-link :to="item.eps ? { path: '/ep_list', query: { book: item.book }} : { path: '/book', query: { book: item.book }}">
                    <div class="book-cover">
                      <el-image :src="buildUrl(item.first_img)" class="book-image" :title="item.book" fit="cover">
                        <template #error>
                          <div class="error-container">
                            <img src="/empty.png" :alt="errorText" />
                            <div class="error-text" v-html="errorText"></div>
                          </div>
                        </template>
                      </el-image>
                      <!-- 已阅进度 pill：封面右下角 -->
                      <span v-if="bookBadge(item)" class="fluent-badge-pill">{{ bookBadge(item) }}</span>
                      <!-- 单本（同人志）操作钮：封面左下角竖排，与 manga 章节卡的 cover-handle 一致。
                           按钮在 router-link 内部，@click.stop.prevent 必须挡住链接跳转，
                           否则点「保留/删除」会顺带打开阅读页。 -->
                      <div v-if="!item.eps" class="cover-handle" @click.stop.prevent>
                        <el-button class="handle-btn cover-btn-filter" type="info" @click="setFilter(item.book)">
                          <el-icon size="large"><Filter /></el-icon>
                        </el-button>
                        <bookHandleBtn
                          :retainCallBack="retainCallBack" :removeCallBack="removeCallBack" :delCallBack="delCallBack"
                          :bookName="item.book" :bookHandlePath="'/comic/handle'" coverMode />
                      </div>
                    </div>
                    <div class="book-info">
                      <span class="book-title">{{ item.book }}</span>
                    </div>
                  </router-link>
                  <div class="book-actions" v-if="item.eps">
                    <span class="eps-badge">
                      <EpisodesIcon />
                      {{ item.eps.length }} Episodes
                    </span>
                  </div>
                </el-card>
              </el-col>
            </el-row>
          </div>
          <div class="demo-pagination-block">
            <el-pagination
                v-model:current-page="indexPage"
                :page-size="pageSize" :total="bookTotal"
                layout="prev, pager, next, jumper"
            />
          </div>
          <topBottom :scrollbarRef="scrollbarRef" :hideDown="true"/>
          <!-- 恢复阅读：最近读过的一本书；manga(有章节)去 ep_list，doujinshi(无章节)直达阅读页 -->
          <button v-if="continueTarget" class="fluent-continue nav-btn" type="button" :title="`恢复阅读：${continueTarget.book}`" @click="goContinue">
            <el-icon size="22"><VideoPlay /></el-icon>
            <span class="fc-label">{{ continueTarget.book }}</span>
          </button>
        </el-scrollbar>
      </el-main>
    </el-container>
</template>

<script setup>
    import {computed, h, ref, onMounted} from 'vue';
    import {useRoute, useRouter} from 'vue-router';
    import axios from "axios";
    import {backend,indexPage,bookList,filteredBookList,sortVal,pageSize, useSettingsStore, listBg, buildUrl} from "@/static/store.js";
    import {ElNotification,ElMessage,ElLoading} from "element-plus";
    import TopBtnGroup from '@/components/TopBtnGroup.vue'
    import bookHandleBtn from '@/components/bookHandleBtn.vue'
    import topBottom from '@/components/topBottom.vue'
    import ProtectedGif from '@/components/func/ProtectedGif.vue'
    import PageBreadcrumb from '@/components/PageBreadcrumb.vue'
    import NavMenuButton from '@/components/NavMenuButton.vue'
    import { Filter, VideoPlay } from '@element-plus/icons-vue';
    import { EpisodesIcon } from '@/icons';
    import { activeLibrary, recordMatchesLibrary, readProgress, listChapterProgressKeys, bookNameFromProgressKey } from '@/components/func/readingProgress.js';

    const settingsStore = useSettingsStore()

    const isListMode = ref(true);
    const apiErr = ref(false);
    const filterKeyword = ref('');
    const keywords_list = ref([]);
    const scrollbarRef = ref(null)
    const list_bg = listBg();
    const errorText = computed(() => '这目录..<br>没有图片...')
    const backendErrText = computed(() => '后端异常...')
    const emptyListText = computed(() =>
      !settingsStore.isPathConfigured
        ? '漫画路径未配置，请点击右上角菜单 → 配置，设置漫画库路径'
        : '没找到书籍列表，点击右上配置修改 path 看看吧...'
    )

    // 添加过滤方法
    const applyFilter = (data) => {
      let result = data
      if (filterKeyword.value) {
        result = result.filter(item => item.book.includes(filterKeyword.value))
      }
      if (settingsStore.isSeriesOnly) {
        result = result.filter(item => item.eps)
      }
      filteredBookList.arr = result
    }

    const extractKeywords = (book) => {
      if (book.includes('[') && book.includes(']')) {
        return book.split('[')[1].split(']')[0]
      }
      return null
    }

    // ------------------------后端交互 & 数据处理
    const getBooks = async(callBack) => {
      const params = {sort: sortVal.value};
      await axios.get(backend() + '/comic/', {params})
        .then(res => {
          apiErr.value = false
          let result = res.data
          callBack(result)
        })
        .catch(function (error) {
          apiErr.value = error?.response?.data === "no books exists"?false:true
        })
    }
    const bookTotal = computed(() => {
      return filteredBookList.arr.length
    });
    const pagedBook = computed(() => {
      const start = (indexPage.value - 1) * pageSize;
      const end = start + pageSize;
      return filteredBookList.arr.slice(start, end);
    });
    // ------------------------渲染相关
    // CGS 深链（cgs-linkage.md P0-2）：useRoute() 必须在 setup 顶层调用，
    // 放在 init()（onMounted 内调用）会在非 setup 上下文抛错，导致 getBooks 永不执行
    const route = useRoute()
    const router = useRouter()

    // 信息架构（menu-ia-audit.md P1-1）：书库页 = 一级层，无返回链
    const breadcrumbItems = computed(() => [{ label: '书库' }])

    // —— 已阅进度 pill（fluent-badge-pill，网格卡片右下）——
    // 系列书：N / M 话（N=当前库下已读章节数，M=总章数）；单本：当前页 / 总页；无记录不渲染。
    // 按库隔离：新键 lib\x1fbook\x1fep 天然分库；旧键 book#ep 只在归属未知/匹配时计入。
    const bookBadge = (item) => {
      const records = settingsStore.pageRecords || {}
      const lib = activeLibrary(settingsStore)
      if (item.eps) {
        let readCount = 0
        listChapterProgressKeys(records, item.book, lib).forEach(() => { readCount++ })
        if (!readCount) return ''
        return `${readCount} / ${item.eps.length} 话`
      }
      // 单本：走 readProgress，自动覆盖新键 / 旧键 / 老裸键三种来源
      const rec = readProgress(settingsStore, item.book, '', lib)
      if (rec === null || rec === undefined) return ''
      if (typeof rec === 'object' && typeof rec.page === 'number' && rec.pageTotal > 0) {
        return `${rec.page + 1} / ${rec.pageTotal}`
      }
      if (typeof rec === 'number') return `P.${rec + 1}`
      return ''
    }

    // —— 恢复阅读（fluent-continue，书库级）——
    // 当前库里 at 最新、且**仍存在于当前列表**的那本书。两道过滤缺一不可：
    //  1) 库归属：manga/doujin 共用一份 pageRecords，不区分就会把另一库的书当续读目标
    //     （切到同人志读一本再切回来，原来的 manga 进度看起来就"丢了"）。
    //  2) 列表存在性：记录可能指向已删/已换库的书。旧实现只取全局最新一条，
    //     那条不在列表里就直接隐藏按钮；改为按 at 倒序找第一条可用的。
    // 路由按「有没有章节」决定（部分同人志本身也是多章节的，不能按库判断）：
    //   item.eps → /ep_list 再由章节级按钮续读；否则 → /book 直接进阅读页。
    const continueTarget = computed(() => {
      const records = settingsStore.pageRecords || {}
      const lib = activeLibrary(settingsStore)
      const candidates = []
      let index = 0
      for (const [key, rec] of Object.entries(records)) {
        if (!recordMatchesLibrary(rec, lib)) continue
        const at = (rec && typeof rec === 'object' && typeof rec.at === 'number') ? rec.at : 0
        // index 是并列时的 tie-break：同一毫秒写入的两条记录（脚本/测试常见）at 相等，
        // 只看 at 排序结果依赖插入序，这里显式取后者，与「后写更新」的语义一致
        candidates.push({ key, at, index: index++ })
      }
      candidates.sort((a, b) => (b.at - a.at) || (b.index - a.index))
      for (const { key } of candidates) {
        // 新旧两种键格式都要能解出书名（新键 lib\x1fbook\x1fep，旧键 book#ep）
        const book = bookNameFromProgressKey(key)
        const item = filteredBookList.arr.find((b) => b.book === book)
        if (item) return { book, item }
      }
      return null
    })
    const goContinue = () => {
      if (!continueTarget.value) return
      const { book, item } = continueTarget.value
      if (item.eps) {
        router.push({ path: '/ep_list', query: { book } })
      } else {
        router.push({ path: '/book', query: { book } })
      }
    }

    const init = () => {
      // 从 localStorage 读取排序值
      const savedSort = localStorage.getItem('sortValue')
      if (savedSort) {
        sortVal.value = savedSort
      }

      // 从 localStorage 读取筛选关键字
      const savedFilter = localStorage.getItem('filterKeyword')
      if (savedFilter) {
        filterKeyword.value = savedFilter
      }

      // CGS 深链（cgs-linkage.md P0-2）：/?q=<名>&auto=1 → 填筛选并覆盖本地暂存关键字
      const deepQ = (route.query.q || '').toString().trim()
      if (deepQ) {
        filterKeyword.value = deepQ
        localStorage.setItem('filterKeyword', deepQ)
        if (route.query.auto === '1') {
          localStorage.removeItem('filterKeyword')
        }
      }
      
      getBooks(callBack)
      function callBack(data){
        bookList.arr = data
        applyFilter(data)
        // 异步提取关键词
        setTimeout(() => {
          const keywords = new Set()
          data.forEach(item => {
            const keyword = extractKeywords(item.book)
            if (keyword) keywords.add(keyword.slice(0, 20))
          })
          keywords_list.value = Array.from(keywords).sort((a, b) => a.localeCompare(b))
        }, 0)
      }
    }

    onMounted(async () => {
      try {
        const [eroRes, confRes] = await Promise.all([
          axios.get(backend() + '/comic/switch_ero/'),
          axios.get(backend() + '/comic/conf')
        ])
        if (eroRes.data !== settingsStore.viewSettings.isEro) {
          settingsStore.viewSettings.isEro = eroRes.data
        }
        settingsStore.setPathConfigured(confRes.data.path_configured)
      } catch (e) {
        console.warn('获取初始状态失败，使用本地缓存')
      }
      init()
    })
    const reload = (refreshFilterKeyword = false) => {
      if (refreshFilterKeyword) {
        filterKeyword.value = ''
        localStorage.removeItem('filterKeyword')
        settingsStore.setSeriesOnly(false)
      }
      init()
    }
    function retainCallBack(done, path){
        notification('已移至保留目录', 'success', path)
        reload()
      }
    function removeCallBack(done, path){
        notification('已删至回收站', 'warning', path)
        reload()
      }
    function delCallBack(done, _){
        notification('已彻底删除', 'error', _)
        reload()
      }
    const notification = (handle, _type, book) => {
      ElNotification({
        title: handle,
        message: h('i', { style: 'color: teal;font-size: 18px' }, book),
        type: _type,
        duration: 3500,
      })
    }
    function sv_sort(val){
      sortVal.value = val
      reload()
    }

    const handleswitchEro = async (enable) => {
      const loading = ElLoading.service({
        lock: true,
        text: '正在切换模式，请稍候...',
        background: 'rgba(0, 0, 0, 0.7)',
      })
      try {
        await axios.post(backend() + '/comic/switch_ero', null, { params: { enable } })
        settingsStore.toggle18Mode()
        ElMessage({
          message: enable ? '已切换至「同人志」模式' : '已切换至「普通」模式',
          type: enable ? 'success' : 'info', duration: 2500
        })
        init()
      } catch (e) {
        if (e.response?.status === 403) {
          ElMessage.error('切换同人志已被锁定')
        }
      } finally {
        loading.close()
      }
    }

    const handleFilter = (keyword) => {
      filterKeyword.value = keyword
      localStorage.setItem('filterKeyword', keyword)
      applyFilter(bookList.arr)
    }

    // 筛空「回到全部」：清筛选 + 清 URL 深链参数 + 内存重过滤（数据已在，不重新拉后端）
    const clearFilter = () => {
      filterKeyword.value = ''
      localStorage.removeItem('filterKeyword')
      router.replace({ query: {} })
      applyFilter(bookList.arr)
    }

    const setFilter = (book) => {
      // 当book为`[artist]xxx`形式时，keyword=artist
      let keyword
      if (book.includes('[') && book.includes(']')) {
        keyword = book.split('[')[1].split(']')[0]
        handleFilter(keyword)
      } else {
        ElMessage({
          message: '没有适用过滤的规则',
          type: 'warning',
        });
      }
    }

</script>
<style lang="scss" scoped>
    @use '@/styles/books_list.scss';
    @use '@/styles/empty.scss';

.books-list-container {
  position: relative;
  /* 窄屏：顶栏按钮组贴底悬浮，页内浮钮（上下箭头、恢复阅读）统一抬到条上方 */
  @include books_list.bottom-floating-header;
}

/* fluent-continue：恢复阅读浮钮（书库级）。与 nav-btn（el-backtop）同列竖向排队 */
.fluent-continue {
  position: fixed;
  right: 5vw;
  bottom: var(--rv-fab-bottom, 8vh);
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 30vw;
  min-height: 40px;
  padding: 8px 16px;
  border: none;
  border-radius: 999px;
  cursor: pointer;
  font-size: 14px;
  color: var(--el-text-color-primary);
  background: var(--el-mask-color, #ffffff61);
  backdrop-filter: blur(12px) saturate(1.4);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14), inset 0 0 0 1px var(--el-border-color-lighter, #ebeef5);
  transition: background-color 0.2s, transform 0.2s, box-shadow 0.2s;

  /* 图标与 nav-btn（el-backtop）的 #00f5e1 保持一致 */
  .el-icon {
    color: #00f5e1;
  }
}

.fc-label {
  /* flex 子项默认 min-width:auto 拒绝收缩，长书名会把按钮撑爆；显式归零才能触发省略号 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fluent-continue:hover {
  transform: translateY(-2px);
  color: var(--el-color-primary);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.2), inset 0 0 0 1px var(--el-color-primary-light-5, #a0cfff);
}

.fluent-continue:active {
  transform: translateY(0) scale(0.97);
}

html.dark .fluent-continue {
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5), inset 0 0 0 1px var(--el-border-color-dark, #333);
}

.eps-badge {
  display: inline-flex;
  align-items: center;
  width: 100%;
  height: 32px;
  gap: 6px;
  padding: 6px 12px;
  border-radius: var(--el-border-radius-large);
  background: var(--el-fill-color-light);
  box-shadow: var(--el-box-shadow);
  font-size: 14px;
  color: var(--el-text-color-primary);
  box-sizing: border-box;
  svg { flex-shrink: 0; }
}

.error-container {
  position: relative;
  display: inline-block;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;

  img {
    width: 100%;
    height: auto;
    object-fit: contain;
    margin-top: 3px;
  }
}

.error-text {
  position: relative;
  font-size: 1.1rem;
  font-weight: bold;
  color: #333;
  text-align: center;
  margin-top: 10px;
  padding: 0 5px;
  
  /* 可选文字阴影增强可读性 */
  text-shadow: 1px 1px 2px rgba(255, 255, 255, 0.925);
}
</style>
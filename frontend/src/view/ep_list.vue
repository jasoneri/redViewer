<template>
  <el-container class="ep-list-container">
    <el-header height="5vh" :style="`min-height: 40px`">
      <TopBtnGroupOfEp :bookName="bookName" :previousSeries="previousSeries" :nextSeries="nextSeries" :seriesList="seriesOnly" :back-to="backTo"/>
    </el-header>
    <el-main>
      <PageBreadcrumb :items="breadcrumbItems">
        <template #leading>
          <NavMenuButton />
        </template>
      </PageBreadcrumb>
      <el-scrollbar ref="scrollbarRef">
        <div class="demo-pagination-block">
          <el-pagination
            v-model:current-page="epPage"
            :page-size="pageSize" :total="epTotal"
            layout="prev, pager, next, jumper"
          />
        </div>
        <div class="grid-container">
          <ProtectedGif
            v-if="list_bg" :src="list_bg" class="background-gif" alt=""
          />
          <el-row :gutter="20" class="content-row">
            <el-col v-for="ep in pagedEps" :key="ep.ep" :span="4" :xs="8" :sm="8" :md="6" :lg="4">
              <el-card :body-style="{ padding: '0px' }" class="book-card">
                <router-link :to="{ path: '/book', query: { book: bookName, ep: ep.ep }}">
                  <div class="book-cover">
                    <el-image :src="buildUrl(ep.first_img)" class="book-image" :title="ep.ep" fit="cover">
                      <template #error>
                        <div class="error-container">
                          <img src="/empty.png" alt="error" />
                        </div>
                      </template>
                    </el-image>
                    <!-- 已阅进度 pill：封面右下角（ep_list 封面左下角是操作钮，pill 靠右避让） -->
                    <span v-if="epBadge(ep.ep)" class="fluent-badge-pill">{{ epBadge(ep.ep) }}</span>
                    <!-- 操作钮：封面左下角竖排（上存下删，1:1 方钮），半透明浮在封面上 -->
                    <div class="cover-handle">
                      <bookHandleBtn
                        :retainCallBack="retainCallBack" :removeCallBack="removeCallBack" :delCallBack="delCallBack"
                        :bookName="bookName" :epName="ep.ep" :bookHandlePath="'/comic/handle'" coverMode />
                    </div>
                  </div>
                  <div class="book-info">
                    <span class="book-title">{{ ep.ep }}</span>
                  </div>
                </router-link>
              </el-card>
            </el-col>
          </el-row>
        </div>
        <div class="demo-pagination-block">
          <el-pagination
            v-model:current-page="epPage"
            :page-size="pageSize" :total="epTotal"
            layout="prev, pager, next, jumper"
          />
        </div>
        <topBottom :scrollbarRef="scrollbarRef" :hideDown="true"/>
        <!-- 恢复阅读：有记录才出现，按钮文案为目标章节名；读完顺延下一章 -->
        <button v-if="resume" class="fluent-continue nav-btn" type="button" :title="`恢复阅读：${resume.ep || '本篇'}`" @click="goResume">
          <el-icon size="22"><VideoPlay /></el-icon>
          <span class="fc-label">{{ resume.ep || '本篇' }}</span>
        </button>
      </el-scrollbar>
    </el-main>
  </el-container>
</template>

<script setup>
import { ref, computed, h } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { backend, filteredBookList, pageSize, listBg, buildUrl, useSettingsStore } from '@/static/store.js';
import { ElNotification } from 'element-plus';
import { VideoPlay } from '@element-plus/icons-vue';
import bookHandleBtn from '@/components/bookHandleBtn.vue';
import topBottom from '@/components/topBottom.vue';
import TopBtnGroupOfEp from '@/components/TopBtnGroupOfEp.vue';
import ProtectedGif from '@/components/func/ProtectedGif.vue';
import PageBreadcrumb from '@/components/PageBreadcrumb.vue';
import NavMenuButton from '@/components/NavMenuButton.vue';
import { resumeTarget, activeLibrary, recordMatchesLibrary, readProgress, listChapterProgressKeys } from '@/components/func/readingProgress.js';

const route = useRoute();
const router = useRouter();
const settingsStore = useSettingsStore();
const scrollbarRef = ref(null);
const epPage = ref(1);
const list_bg = listBg();

const bookName = computed(() => route.query.book);

// 信息架构（menu-ia-audit.md P0-3/P1-1）：返回与面包屑去显式父级，不再依赖 router.back()/写死 '/'
const backTo = computed(() => ({ path: '/' }));
const breadcrumbItems = computed(() => {
  const items = [{ label: '书库', to: { path: '/' } }];
  if (bookName.value) items.push({ label: bookName.value });
  return items;
});

const seriesOnly = computed(() => filteredBookList.arr.filter(b => b.eps));

const currentSeriesIndex = computed(() => {
  return seriesOnly.value.findIndex(b => b.book === bookName.value);
});

const previousSeries = () => {
  const idx = currentSeriesIndex.value;
  if (idx > 0) {
    router.push({ path: '/ep_list', query: { book: seriesOnly.value[idx - 1].book } });
  }
};

const nextSeries = () => {
  const idx = currentSeriesIndex.value;
  if (idx < seriesOnly.value.length - 1) {
    router.push({ path: '/ep_list', query: { book: seriesOnly.value[idx + 1].book } });
  }
};

const currentBook = computed(() => {
  return filteredBookList.arr.find(b => b.book === bookName.value);
});

const eps = computed(() => currentBook.value?.eps || []);
const epTotal = computed(() => eps.value.length);
const pagedEps = computed(() => {
  const start = (epPage.value - 1) * pageSize;
  const end = start + pageSize;
  return eps.value.slice(start, end);
});

// —— 已阅进度 pill（fluent-badge-pill）——
// 只认「书+章节」精确记录：readProgress 会回退到裸键（那是给「老数据只有整本记录」的兜底），
// 用在章节徽章上会让所有没读过的章节都显示第一章的进度。这里按新键精确取。
// 同时按库归属过滤：manga/doujin 同名书现在是两条独立记录，各自只看到自己的。
// 有记录才渲染，避免满屏 0/0 噪音；v1 旧记录只显示页码
const epBadge = (ep) => {
  const rec = readProgress(settingsStore, bookName.value, ep, activeLibrary(settingsStore));
  if (rec === null || rec === undefined) return '';
  if (typeof rec === 'object' && typeof rec.page === 'number' && rec.pageTotal > 0) {
    return `${rec.page + 1} / ${rec.pageTotal}`;
  }
  if (typeof rec === 'number') return `P.${rec + 1}`;
  return '';
};

// —— 恢复阅读（fluent-continue）——
// 最近读的章节没读完 → 回那一章；读完 → 顺延下一章；无记录 → 按钮不渲染。
// 按当前库过滤，避免另一库的同名书把续读目标顶掉。
const resume = computed(() =>
  resumeTarget(settingsStore, bookName.value, eps.value, activeLibrary(settingsStore))
);
const goResume = () => {
  if (!resume.value) return;
  const query = resume.value.ep ? { book: bookName.value, ep: resume.value.ep } : { book: bookName.value };
  router.push({ path: '/book', query });
};

function retainCallBack(done, path, epName) {
  notification('已移至保留目录', 'success', path);
  removeEpFromList(epName);
}
function removeCallBack(done, path, epName) {
  notification('已删至回收站', 'warning', path);
  removeEpFromList(epName);
}
function delCallBack(done, path, epName) {
  notification('已彻底删除', 'error', path);
  removeEpFromList(epName);
}

function removeEpFromList(epName) {
  const book = currentBook.value;
  if (book?.eps) {
    const idx = book.eps.findIndex(e => e.ep === epName);
    if (idx !== -1) book.eps.splice(idx, 1);
    if (book.eps.length === 0) {
      // 移除整个 book
      const bookIdx = filteredBookList.arr.findIndex(b => b.book === bookName.value);
      if (bookIdx !== -1) filteredBookList.arr.splice(bookIdx, 1);
      router.push('/');
    }
  }
}

const notification = (handle, _type, book) => {
  ElNotification({
    title: handle,
    message: h('i', { style: 'color: teal;font-size: 18px' }, book),
    type: _type,
    duration: 3500,
  });
};
</script>

<style lang="scss" scoped>
@use '@/styles/books_list.scss';
@use '@/styles/empty.scss';
@use '@/styles/breakpoints' as bp;

.error-container {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  img {
    width: 100%;
    height: auto;
    object-fit: contain;
  }
}

/* 窄屏：顶栏按钮组贴底悬浮，页内浮钮（上下箭头、恢复阅读）统一抬到条上方 */
.ep-list-container {
  @include books_list.bottom-floating-header;
}

/* 封面容器：承载左下角竖排操作钮（bookHandleBtn coverMode） */
.book-cover {
  position: relative;

  .el-image {
    display: block;
  }
}

/* 左下角竖排钮组：上 svBtn 下 delBtn，1:1 方钮（尺寸随断点在 bookHandleBtn 内部自适应） */
.cover-handle {
  position: absolute;
  left: 0;
  bottom: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 0 8px 0 0;
}

/* fluent-continue：恢复阅读浮钮。与 nav-btn（el-backtop）同列竖向排队 */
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
  /* flex 子项默认 min-width:auto 拒绝收缩，长章节名会把按钮撑爆；显式归零才能触发省略号 */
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
</style>
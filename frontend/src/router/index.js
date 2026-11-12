// 引入vue router
import { createRouter, createWebHistory } from 'vue-router'

// 路由配置
const routes = [{
  path: '/',
  name: 'books list',
  meta: {
    title: "书库"
  },
  component: () => import('@/view/books_list.vue')
},{
  path: '/ep_list',
  name: 'ep_list',
  meta: {
    title: "章节列表"
  },
  component: () => import('@/view/ep_list.vue')
},{
  path: '/book',
  name: 'book',
  meta: {
    title: "阅读"
  },
  component: () => import('@/view/book.vue')
},{
  path: '/kemono',
  name: 'kemono',
  meta: {
    title: "Kemono 作者"
  },
  component: () => import('@/view/kemono.vue')
},{
  path: '/kemono_books_list',
  name: 'kemono_books_list',
  meta: {
    title: "Kemono 作品列表"
  },
  component: () => import('@/view/kemono_books_list.vue')
},{
  path: '/kemono_book',
  name: 'kemono_book',
  meta: {
    title: "Kemono 阅读"
  },
  component: () => import('@/view/kemono_book.vue')
},{
  path: '/:pathMatch(.*)*',
  name: 'not-found',
  meta: {
    title: "页面不存在"
  },
  component: () => import('@/view/NotFound.vue')
}]
// 创建 vueRouter 实例
const router = createRouter({
  history: createWebHistory(),
  routes
})
router.beforeEach((to, from) => {
    document.title = to.meta.title || 'comic'
    // 信息架构（menu-ia-audit.md P1-4）：阅读页标题补书名上下文
    if (to.path === '/book' && to.query.book) {
      document.title = to.query.ep ? `${to.query.book} · ${to.query.ep}` : to.query.book
    } else if (to.path === '/kemono_book' && to.query.book) {
      document.title = to.query.book
    }
})

export default router

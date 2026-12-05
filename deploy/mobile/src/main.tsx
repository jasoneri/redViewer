import React from 'react'
import { createRoot } from 'react-dom/client'
import 'antd/dist/reset.css'
import { App } from './App'
import { AppErrorBoundary } from './app-shell/AppErrorBoundary'
import { installAppLog } from './app-shell/appLog'
import './styles.css'

// 先装日志桥再渲染：首屏期间的异常/崩溃也要留下记录（顺序不能反）。
installAppLog()

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
)
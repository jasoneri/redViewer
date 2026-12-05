import { Component, type ErrorInfo, type ReactNode } from 'react'
import { appLog, describeError, viewportSnapshot } from './appLog'

// 渲染期崩溃的兜底（闪退取证链路的一环）。
//
// 之前没有错误边界：任何 render 期异常都会让 React 卸载整棵树 → 白屏，而 release 包里
// 连 console 都不落盘，等于什么都没留下。这里做两件事：把错误连同视口快照写进运行日志，
// 再给用户一个「重新加载」的出口，而不是一片黑。

type AppErrorBoundaryProps = { children: ReactNode }
type AppErrorBoundaryState = { error: Error | null }

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    appLog.error(
      `[react-boundary] 渲染崩溃: ${describeError(error)}${info.componentStack ? `\n--- componentStack ---${info.componentStack}` : ''}`,
      viewportSnapshot(),
    )
    // 白屏后用户会立刻去翻日志，先把缓冲刷到磁盘。
    void appLog.flush()
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="shell app-crash">
        <div className="empty-state">
          <strong>界面渲染出错</strong>
          <span>错误与视口信息已写入运行日志，可在「自定义设置 → 运行日志」里分享出来。</span>
          <span className="app-crash-message">{this.state.error.message}</span>
          <button type="button" onClick={() => window.location.reload()}>重新加载</button>
        </div>
      </div>
    )
  }
}
import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/** 渲染兜底：任意组件抛错时给出可读提示和重试，而不是整页白屏 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[radar] 界面渲染失败", error, info.componentStack);
  }

  private retry = () => {
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="app" style={{ gridTemplateColumns: "1fr" }}>
        <main className="main">
          <div className="content">
            <div className="empty" role="alert">
              <div className="empty__icon">
                <AlertTriangle size={26} />
              </div>
              <h3>界面渲染出错了</h3>
              <p>可以先点重试恢复；如果反复出现，请把下面的错误信息反馈给我们。</p>
              <pre
                className="hint mono"
                style={{
                  whiteSpace: "pre-wrap",
                  textAlign: "left",
                  maxWidth: 680,
                  maxHeight: 220,
                  margin: "0 auto 16px",
                  overflow: "auto",
                }}
              >
                {this.state.error.message || String(this.state.error)}
              </pre>
              <button type="button" className="btn btn--primary" onClick={this.retry}>
                <RotateCcw size={13} /> 重试
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }
}

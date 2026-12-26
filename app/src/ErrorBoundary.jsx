import React from "react";

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || "Unexpected error" };
  }

  componentDidCatch(error, info) {
    console.error("AppErrorBoundary:", error, info?.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="app">
          <div className="empty">
            <p className="err" style={{ marginTop: 0 }}>Something went wrong.</p>
            <p className="muted small">{this.state.message}</p>
            <button className="link-btn" onClick={() => window.location.reload()}>
              Reload app
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

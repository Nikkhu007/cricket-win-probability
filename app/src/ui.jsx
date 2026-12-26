import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

/* ---------- toasts ---------- */
const ToastCtx = createContext(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastHost({ children }) {
  const [items, setItems] = useState([]);
  const idRef = useRef(0);

  const push = useCallback((message, opts = {}) => {
    const id = ++idRef.current;
    setItems((list) => [...list, { id, message, action: opts.action, label: opts.label }]);
    const ttl = opts.ttl ?? (opts.action ? 7000 : 3200);
    setTimeout(() => setItems((list) => list.filter((t) => t.id !== id)), ttl);
  }, []);

  const dismiss = (id) => setItems((list) => list.filter((t) => t.id !== id));
  const value = useMemo(() => push, [push]);

  return (
    <ToastCtx.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div className="toast" key={t.id}>
            <span>{t.message}</span>
            {t.action ? (
              <button
                onClick={() => {
                  t.action();
                  dismiss(t.id);
                }}
              >
                {t.label || "Retry"}
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ---------- error boundary ---------- */
export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    if (typeof console !== "undefined") console.error("tab crashed:", error, info?.componentStack);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="empty" role="alert">
          <b>{this.props.label || "This section broke"}</b>
          {String(this.state.error.message || this.state.error)}
          <div style={{ marginTop: 12 }}>
            <button className="link-btn" onClick={() => this.setState({ error: null })}>Try again</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ---------- skeletons ---------- */
export function SkeletonTab({ rows = 3 }) {
  return (
    <div aria-hidden="true">
      <div className="sk sk-line" style={{ width: "40%" }} />
      <div className="sk sk-prob" />
      <div className="sk sk-bar" />
      <div className="sk sk-line" style={{ width: "70%" }} />
      {Array.from({ length: rows }).map((_, i) => (
        <div className="sk sk-line" key={i} style={{ width: `${90 - i * 12}%` }} />
      ))}
      <div className="sk sk-block" />
    </div>
  );
}

/* ---------- empty state ---------- */
export function Empty({ title, children }) {
  return (
    <div className="empty">
      <b>{title}</b>
      {children}
    </div>
  );
}

/* ---------- debounce ---------- */
export function useDebounced(value, delay = 180) {
  const [out, setOut] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setOut(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return out;
}

/* ---------- theme ---------- */
export function useTheme() {
  const [theme, setTheme] = useState(() => {
    if (typeof document === "undefined") return "light";
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("theme", theme);
    } catch {}
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0b1220" : "#f7f8f5");
  }, [theme]);

  const toggle = () => setTheme((t) => (t === "dark" ? "light" : "dark"));
  return { theme, toggle };
}

export function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button className="toggle" onClick={toggle} aria-label={`Switch to ${next} theme`} title={`Switch to ${next} theme`}>
      {theme === "dark" ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M19 5l-1.5 1.5M6.5 17.5L5 19" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
        </svg>
      )}
    </button>
  );
}

/* ---------- dual probability bar ---------- */
export function ProbBar({ p, chaseLabel = "Chasing side", otherLabel = "Other side" }) {
  const pct = p == null ? 50 : Math.max(0, Math.min(100, p * 100));
  return (
    <>
      <div className="pbar" role="img" aria-label={`${chaseLabel} ${pct.toFixed(0)} percent, ${otherLabel} ${(100 - pct).toFixed(0)} percent`}>
        <i className="chase" style={{ width: `${pct}%` }} />
        <i className="other" style={{ width: `${Math.max(0, 100 - pct)}%` }} />
      </div>
      <div className="pbar-legend" aria-hidden="true">
        <span>{chaseLabel} {pct.toFixed(0)}%</span>
        <span>{otherLabel} {(100 - pct).toFixed(0)}%</span>
      </div>
    </>
  );
}

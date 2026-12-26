import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import { ErrorBoundary, ToastHost } from "./ui.jsx";
import "./styles.css";

createRoot(document.getElementById("root")).render(
  <ErrorBoundary label="The app hit an error">
    <ToastHost>
      <App />
    </ToastHost>
  </ErrorBoundary>
);

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}

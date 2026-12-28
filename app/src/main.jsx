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
  // A new deploy installs a new service worker and takes control of the page.
  // Reload once when that happens, so a shipped fix reaches an app that was
  // already open without anyone having to do it by hand. Only when a worker was
  // already in charge: on a first visit there is nothing to replace.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}

import { createRoot } from "react-dom/client";
import { ensureThemeVars } from "./theme-vars";
import { attachInteractionLag } from "./interaction-lag";
import { ErrorBoundary } from "./components/ErrorBoundary";
import App from "./App";
import { useChatStore } from "./stores/chatStore";
import "./styles.css";

// Diagnostics-only handle: probes (scripts/diagnose-*.mjs) drive the REAL store
// through the production event path (applyEvent) instead of mocking a second one.
// Not used by app code; harmless in production (a single extra global reference).
(window as unknown as { useChatStore?: typeof useChatStore }).useChatStore = useChatStore;

// Any renderer JS error lands in the main-process debug log (pipi-debug.log)
// so remote-side failures are diagnosable without the dev terminal.
window.addEventListener("error", (e) => {
  try {
    window.api.debug.log(`renderer-ERROR ${e.message} @ ${(e.filename ?? "").split("/").pop()}:${e.lineno} ${(e.error?.stack ?? "").split("\n").slice(0, 3).join(" | ")}`);
  } catch {
    /* preload missing (tests) */
  }
});
window.addEventListener("unhandledrejection", (e) => {
  try {
    window.api.debug.log(`renderer-UNHANDLED ${String((e.reason as Error | undefined)?.message ?? e.reason).slice(0, 300)}`);
  } catch {
    /* preload missing (tests) */
  }
});

// Inject the token-derived CSS variables before first paint.
ensureThemeVars();

// Renderer-side interaction latency → the same log file as the main-process lag
// monitor, so "点了有延迟" is a number with a target on both sides of the IPC.
// One line per 10s window, only when an interaction was actually slow.
attachInteractionLag((_sample, line) => {
  try {
    window.api.debug.log(line, "warn");
  } catch {
    /* preload missing (tests) — diagnostics must never break the app */
  }
});

// A render error anywhere below must never leave a blank window.
createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);

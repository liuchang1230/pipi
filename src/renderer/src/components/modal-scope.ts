import { useLayoutEffect, useRef, useState } from "react";

interface Scope { root: HTMLElement; panel: HTMLElement; dismiss: () => void; invoker: HTMLElement | null }
const scopes: Scope[] = [];
const visible = (el: HTMLElement) => el.isConnected && el.getClientRects().length > 0;
const candidates = (panel: HTMLElement) => Array.from(panel.querySelectorAll<HTMLElement>(
  'button, input, select, textarea, a[href], [tabindex], [contenteditable="true"]',
)).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled, [aria-disabled="true"]') && visible(el));
function topScope(): Scope | undefined {
  return scopes.filter((s) => visible(s.root)).sort((a, b) =>
    (Number(getComputedStyle(a.root).zIndex) || 0) - (Number(getComputedStyle(b.root).zIndex) || 0)
    || scopes.indexOf(a) - scopes.indexOf(b),
  ).at(-1);
}
export function hasModalScope(): boolean { return !!topScope(); }
export function modalOwnsElement(el: Element | null): boolean {
  const top = topScope();
  return !top || !!el && top.panel.contains(el);
}
function focusScope(scope: Scope) {
  if (!scope.panel.contains(document.activeElement)) (candidates(scope.panel)[0] ?? scope.panel).focus();
}
function onFocus(event: FocusEvent) {
  const top = topScope();
  if (top && !top.panel.contains(event.target as Node)) focusScope(top);
}
function onKey(event: KeyboardEvent) {
  const top = topScope();
  if (!top || event.isComposing) return;
  if (event.key === "Escape") {
    // Consume even if dismissal is temporarily disabled by the owning form.
    event.preventDefault();
    event.stopImmediatePropagation();
    top.dismiss();
  } else if (event.key === "Tab") {
    const items = candidates(top.panel);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (!items.length || index < 0 || event.shiftKey && index === 0 || !event.shiftKey && index === items.length - 1) {
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0])?.focus();
      if (!items.length) top.panel.focus();
    }
  }
}
/** Register only real blocking overlays, not popovers or docked prompts. */
export function useModalScope(dismiss: () => void, enabled = true) {
  const [root, ref] = useState<HTMLDivElement | null>(null);
  const latest = useRef(dismiss);
  latest.current = dismiss;
  useLayoutEffect(() => {
    if (!enabled || !root) return;
    const panel = root.querySelector<HTMLElement>(".dialog") ?? root;
    const oldTabIndex = panel.getAttribute("tabindex");
    panel.tabIndex = -1;
    const oldRole = panel.getAttribute("role");
    const oldModal = panel.getAttribute("aria-modal");
    if (!oldRole) panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    const scope: Scope = { root, panel, dismiss: () => latest.current(), invoker: document.activeElement as HTMLElement | null };
    scopes.push(scope);
    if (scopes.length === 1) {
      window.addEventListener("keydown", onKey, true);
      document.addEventListener("focusin", onFocus, true);
    }
    // Existing autoFocus and safe Cancel selection take precedence.
    if (topScope() === scope) focusScope(scope);
    return () => {
      const wasTop = topScope() === scope;
      scopes.splice(scopes.indexOf(scope), 1);
      if (oldTabIndex === null) panel.removeAttribute("tabindex"); else panel.setAttribute("tabindex", oldTabIndex);
      if (oldRole === null) panel.removeAttribute("role");
      if (oldModal === null) panel.removeAttribute("aria-modal"); else panel.setAttribute("aria-modal", oldModal);
      if (!scopes.length) {
        window.removeEventListener("keydown", onKey, true);
        document.removeEventListener("focusin", onFocus, true);
      }
      // React may hide/remove the panel before cleanup: retain logical ownership.
      if (wasTop || !hasModalScope()) queueMicrotask(() => {
        const top = topScope();
        if (scope.invoker && visible(scope.invoker) && (!top || top.panel.contains(scope.invoker))) scope.invoker.focus();
        else if (top) focusScope(top);
        else if (document.activeElement === document.body || panel.contains(document.activeElement)) {
          candidates(document.body).find((el) => !panel.contains(el))?.focus();
        }
      });
    };
  }, [enabled, root]);
  return ref;
}

import { invoke } from "@sber-hrp-core/mobile-bridge";

const MARK = "__microTop1BackV2";
const TRANSFER = "__microTop1TransferV2";
const BUTTON = '[data-testid="micro-top1-navigation-back"]';
const TAP_GAP = 350;
const RETRY_AFTER = 3000;

// steps — число шагов до предыдущего экрана (0 в корне), slot — позиция в истории.
type Entry = { steps: number; slot: number };
type Gesture = { event: Event; clicked: number; link?: string };
type Transfer = Entry & { from: string; sent: number; backAt: number; clicked: number; link: string };

const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function marked(state: unknown, entry: Entry) {
  const data = state ?? {};
  if (typeof data !== "object") return data;
  const proto: unknown = Object.getPrototypeOf(data);
  return proto === Object.prototype || proto === null ? { ...data, [MARK]: entry } : data;
}

function pushSteps(steps: number, from: string, to: string, user: boolean) {
  if (from === to) return steps ? steps + 1 : 0; // Пропускаем query и hash.
  return steps > 0 || user ? 1 : 0; // Стартовые редиректы остаются в корне.
}

// Одноразовая передача между документами. Внутри SPA хватает window.history.state.
function transfer(data?: Transfer): Transfer | undefined {
  try {
    if (data) {
      window.sessionStorage.setItem(TRANSFER, JSON.stringify(data));
      return undefined;
    }
    const raw = window.sessionStorage.getItem(TRANSFER);
    if (!raw) return undefined;
    window.sessionStorage.removeItem(TRANSFER);
    const prev = JSON.parse(raw) as Partial<Transfer> | null;
    if (!prev || !valid(prev.steps) || !valid(prev.slot) || typeof prev.from !== "string") return undefined;
    if (!valid(prev.sent) || Math.abs(Date.now() - prev.sent) > 60_000) return undefined;
    return {
      steps: prev.steps,
      slot: prev.slot,
      from: prev.from,
      sent: prev.sent,
      backAt: valid(prev.backAt) && prev.backAt <= Date.now() ? prev.backAt : 0,
      clicked: valid(prev.clicked) ? prev.clicked : 0,
      link: typeof prev.link === "string" ? prev.link : "",
    };
  } catch {
    return undefined; // Хранилище может быть отключено.
  }
}

function initialSteps(prev?: Transfer) {
  if (!prev) return 0;
  const to = window.location.pathname;
  const nav = window.performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (nav?.type === "reload") return prev.from === to ? prev.steps : 0;
  if (nav && nav.type !== "navigate") return 0;

  const delay = window.performance.timeOrigin - prev.clicked;
  const link = prev.link === to && Math.abs(delay) < 10_000;
  if (!link) {
    const ref = document.referrer && new URL(document.referrer);
    if (!ref || ref.origin !== window.location.origin || ref.pathname !== prev.from) return 0;
    if (window.history.length === prev.slot + 1) return prev.steps; // window.location.replace
  }
  return pushSteps(prev.steps, prev.from, to, link || (delay >= -50 && delay < 1000));
}

// Защита от второго тапа должна пережить перемонтирование кнопки после возврата.
let blockedUntil = 0;
let backAt = 0;

export function goBack(): void {
  window.history.back();
}

export async function closeWebview(): Promise<boolean> {
  try {
    const result: unknown = await invoke("/core/webview/close");
    return result !== false;
  } catch {
    return false;
  }
}

function install() {
  const controller = new AbortController();
  const { signal } = controller;
  const replace = window.history.replaceState.bind(window.history);
  const prev = transfer();
  if (prev?.backAt) blockedUntil = prev.backAt + TAP_GAP;
  let gesture: Gesture | undefined;
  let path = window.location.pathname;

  function restore(steps: number): Entry {
    const state = window.history.state as Record<string, unknown> | null;
    const saved = state?.[MARK] as Partial<Entry> | undefined;
    if (saved && valid(saved.steps) && valid(saved.slot)) return { steps: saved.steps, slot: saved.slot };
    const current = { steps, slot: window.history.length - 1 };
    try {
      replace(marked(state, current), "");
    } catch {
      // При отказе записи остаётся позиция в памяти.
    }
    return current;
  }

  let entry = restore(initialSteps(prev));

  function remember(event: Event) {
    const target = event.target;
    if (!event.isTrusted || !(target instanceof Element) || target.closest(BUTTON)) return;
    if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)) return;
    gesture = { event, clicked: 0 };
    if (event.type !== "click" || !(event instanceof MouseEvent)) return;
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    gesture.clicked = Date.now();
    const anchor = target.closest<HTMLAnchorElement>("a[href]:not([download])");
    if (anchor?.origin === window.location.origin && (!anchor.target || anchor.target === "_self")) {
      gesture.link = anchor.pathname;
    }
  }

  // Reach может сообщать PUSH и для replace. Учитываем фактический вызов браузера.
  function observe(method: "pushState" | "replaceState") {
    const original = window.history[method];
    const descriptor = Object.getOwnPropertyDescriptor(window.history, method);
    const wrapped: typeof original = function wrap(this: History, data: unknown, title, url) {
      if (signal.aborted || this !== window.history) {
        original.call(this, data, title, url);
        return;
      }
      let next = entry;
      if (method === "pushState") {
        const to = url ? new URL(url, document.baseURI).pathname : path;
        const direct = !!gesture && gesture.event.eventPhase !== Event.NONE;
        const link = gesture?.link === to && Date.now() - gesture.clicked < 10_000;
        next = { steps: pushSteps(entry.steps, path, to, direct || link), slot: entry.slot + 1 };
      }
      original.call(this, marked(data, next), title, url);
      entry = next;
      path = window.location.pathname;
      if (method === "pushState") gesture = undefined;
    };
    if (!Reflect.set(window.history, method, wrapped)) return;
    signal.addEventListener("abort", () => {
      if (window.history[method] !== wrapped) return;
      if (descriptor) Object.defineProperty(window.history, method, descriptor);
      else Reflect.deleteProperty(window.history, method);
    });
  }

  observe("pushState");
  observe("replaceState");
  ["click", "pointerup", "touchend", "keydown"].forEach((type) => {
    window.addEventListener(type, remember, { capture: true, signal });
  });

  function onPop() {
    entry = restore(path === window.location.pathname && entry.steps ? entry.steps + 1 : 0);
    path = window.location.pathname;
    gesture = undefined;
    if (backAt) blockedUntil = backAt + TAP_GAP;
    backAt = 0;
  }

  function onHide() {
    const link = gesture?.event.defaultPrevented ? "" : (gesture?.link ?? "");
    transfer({ ...entry, from: path, sent: Date.now(), backAt, clicked: gesture?.clicked ?? 0, link });
    gesture = undefined;
  }

  function onShow(event: PageTransitionEvent) {
    if (!event.persisted) return;
    blockedUntil = (transfer()?.backAt ?? 0) + TAP_GAP;
    backAt = 0;
    entry = restore(entry.steps);
    path = window.location.pathname;
  }

  window.addEventListener("popstate", onPop, { capture: true, signal });
  window.addEventListener("pagehide", onHide, { signal });
  window.addEventListener("pageshow", onShow, { signal });

  async function click() {
    const now = Date.now();
    if (now < blockedUntil) return;
    gesture = undefined;
    const until = now + RETRY_AFTER;
    blockedUntil = until;
    const { steps } = entry;
    if (steps > 0 && steps < window.history.length) {
      backAt = now;
      try {
        if (steps === 1) goBack();
        else window.history.go(-steps);
        return;
      } catch {
        backAt = 0;
      }
    } else if (await closeWebview()) return;
    if (blockedUntil === until) blockedUntil = 0;
  }
  return { click, controller };
}

let active: ReturnType<typeof install> | undefined;
const clients = new Set<() => void>();

export function trackNavigation(): () => void {
  active ??= install();
  const unsubscribe = () => {
    if (clients.delete(unsubscribe) && !clients.size) {
      active?.controller.abort();
      active = undefined;
    }
  };
  clients.add(unsubscribe);
  return unsubscribe;
}

export function handleNavigationClick(): void {
  void active?.click();
}

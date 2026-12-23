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

const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;

function marked(state: object | null, entry: Entry) {
  const proto = Object.getPrototypeOf(state ?? {});
  return proto === Object.prototype || proto === null ? { ...state, [MARK]: entry } : state;
}

function pushSteps(steps: number, from: string, to: string, user: boolean) {
  if (from === to) return steps ? steps + 1 : 0; // Пропускаем query и hash.
  return steps > 0 || user ? 1 : 0; // Стартовые редиректы остаются в корне.
}

// Одноразовая передача между документами. Внутри SPA хватает history.state.
function transfer(data?: Transfer): Transfer | undefined {
  try {
    if (data) {
      sessionStorage.setItem(TRANSFER, JSON.stringify(data));
      return;
    }
    const raw = sessionStorage.getItem(TRANSFER);
    if (!raw) return;
    sessionStorage.removeItem(TRANSFER);
    const prev: Transfer = JSON.parse(raw);
    if (!valid(prev.steps) || !valid(prev.slot) || typeof prev.from !== "string") return;
    if (!valid(prev.sent) || Math.abs(Date.now() - prev.sent) > 60_000) return;
    if (!valid(prev.backAt) || prev.backAt > Date.now()) prev.backAt = 0;
    return prev;
  } catch {
    return undefined; // Хранилище может быть отключено.
  }
}

function initialSteps(prev?: Transfer) {
  if (!prev) return 0;
  const to = location.pathname;
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const type = nav?.type ?? performance.navigation?.type;
  if (type === "reload" || type === 1) return prev.from === to ? prev.steps : 0;
  if (type !== "navigate" && type !== 0) return 0;

  const delay = performance.timeOrigin - prev.clicked;
  const link = prev.link === to && Math.abs(delay) < 10_000;
  if (!link) {
    const ref = document.referrer && new URL(document.referrer);
    if (!ref || ref.origin !== location.origin || ref.pathname !== prev.from) return 0;
    if (history.length === prev.slot + 1) return prev.steps; // location.replace
  }
  return pushSteps(prev.steps, prev.from, to, link || (delay >= -50 && delay < 1000));
}

// Защита от второго тапа должна пережить перемонтирование кнопки после возврата.
let blockedUntil = 0;
let backAt = 0;

export const goBack = () => history.back();

export async function closeWebview() {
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
  const replace = history.replaceState.bind(history);
  const prev = transfer();
  if (prev?.backAt) blockedUntil = prev.backAt + TAP_GAP;
  let gesture: Gesture | undefined;
  let path = location.pathname;
  let entry = restore(initialSteps(prev));

  function restore(steps: number): Entry {
    const saved = history.state?.[MARK];
    if (saved && valid(saved.steps) && valid(saved.slot)) return saved;
    const current = { steps, slot: history.length - 1 };
    try {
      replace(marked(history.state, current), "");
    } catch {
      // При отказе записи остаётся позиция в памяти.
    }
    return current;
  }

  function remember(event: Event) {
    const target = event.target;
    if (!event.isTrusted || !(target instanceof Element) || target.closest(BUTTON)) return;
    if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)) return;
    gesture = { event, clicked: 0 };
    if (event.type !== "click" || !(event instanceof MouseEvent)) return;
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    gesture.clicked = Date.now();
    const a = target.closest<HTMLAnchorElement>("a[href]:not([download])");
    if (a?.origin === location.origin && (!a.target || a.target === "_self")) gesture.link = a.pathname;
  }

  // Reach может сообщать PUSH и для replace. Учитываем фактический вызов браузера.
  for (const name of ["pushState", "replaceState"] as const) {
    const original = history[name];
    const descriptor = Object.getOwnPropertyDescriptor(history, name);
    const wrapped: typeof original = function (this: History, data, title, url) {
      if (signal.aborted || this !== history) return original.call(this, data, title, url);
      let next = entry;
      if (name === "pushState") {
        const to = url ? new URL(String(url), document.baseURI).pathname : path;
        const direct = !!gesture && gesture.event.eventPhase !== Event.NONE;
        const link = gesture?.link === to && Date.now() - gesture.clicked < 10_000;
        next = { steps: pushSteps(entry.steps, path, to, direct || link), slot: entry.slot + 1 };
      }
      original.call(this, marked(data, next), title, url);
      entry = next;
      path = location.pathname;
      if (name === "pushState") gesture = undefined;
    };
    if (!Reflect.set(history, name, wrapped)) continue;
    signal.addEventListener("abort", () => {
      if (history[name] !== wrapped) return;
      if (descriptor) Object.defineProperty(history, name, descriptor);
      else Reflect.deleteProperty(history, name);
    });
  }

  for (const type of ["click", "pointerup", "touchend", "keydown"]) {
    window.addEventListener(type, remember, { capture: true, signal });
  }
  window.addEventListener("popstate", () => {
    entry = restore(path === location.pathname && entry.steps ? entry.steps + 1 : 0);
    path = location.pathname;
    gesture = undefined;
    if (backAt) blockedUntil = backAt + TAP_GAP;
    backAt = 0;
  }, { capture: true, signal });

  window.addEventListener("pagehide", () => {
    const link = gesture?.event.defaultPrevented ? "" : (gesture?.link ?? "");
    transfer({ ...entry, from: path, sent: Date.now(), backAt, clicked: gesture?.clicked ?? 0, link });
    gesture = undefined;
  }, { signal });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    blockedUntil = (transfer()?.backAt ?? 0) + TAP_GAP;
    backAt = 0;
    entry = restore(entry.steps);
    path = location.pathname;
  }, { signal });

  async function click() {
    const now = Date.now();
    if (now < blockedUntil) return;
    gesture = undefined;
    const until = now + RETRY_AFTER;
    blockedUntil = until;
    const { steps } = entry;
    if (steps > 0 && steps < history.length) {
      backAt = now;
      try {
        return steps === 1 ? goBack() : history.go(-steps);
      } catch {
        backAt = 0;
      }
    } else if (await closeWebview()) return;
    if (blockedUntil === until) blockedUntil = 0;
  }
  return { click, dispose: () => controller.abort() };
}

let active: ReturnType<typeof install> | undefined;
const clients = new Set<() => void>();

export function trackNavigation() {
  active ??= install();
  const unsubscribe = () => {
    if (clients.delete(unsubscribe) && !clients.size) {
      active?.dispose();
      active = undefined;
    }
  };
  clients.add(unsubscribe);
  return unsubscribe;
}

export function handleNavigationClick() {
  void active?.click();
}

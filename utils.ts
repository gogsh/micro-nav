import { invoke } from "@sber-hrp-core/mobile-bridge";

// Число физических шагов до предыдущего экрана. Ноль означает корень WebView.
const MARK = "__microTop1BackV2";
const TRANSFER = "__microTop1TransferV2";
const BUTTON = '[data-testid="micro-top1-navigation-back"]';
const TAP_GAP_MS = 350;
const RETRY_MS = 3000;

type Entry = { steps: number; slot: number };

function debug(action: string, steps: number) {
  if ((window as Window & { __microTop1Debug?: boolean }).__microTop1Debug) {
    console.debug("[MicroTop1]", action, { steps, length: history.length });
  }
}

type State = Record<string, unknown>;
type Intent = "root" | "screen";
type Route = { from: RegExp; to: RegExp; intent: Intent };

// Заполните только если приложение выполняет неоднозначные отложенные переходы.
// Первым проверяется более специфичное правило.
const routes: Route[] = [];

function intentFor(from: string, to: string) {
  return routes.find((rule) => rule.from.test(from) && rule.to.test(to))?.intent;
}

function isRecord(value: unknown): value is State {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function readEntry(): Entry | undefined {
  const entry = history.state?.[MARK];
  if (
    Number.isSafeInteger(entry?.steps) &&
    entry.steps >= 0 &&
    Number.isSafeInteger(entry?.slot) &&
    entry.slot >= 0
  )
    return entry as Entry;
  return undefined;
}

function marked(state: unknown, entry: Entry) {
  // Массивы, даты и примитивы нельзя подменять объектом.
  return state == null || isRecord(state) ? { ...state, [MARK]: entry } : state;
}

function pushSteps(steps: number, from: string, to: string, user: boolean) {
  const intent = intentFor(from, to);
  if (intent === "root") return 0;
  if (intent === "screen") return 1;
  if (from === to) return steps > 0 ? steps + 1 : 0;
  // На стартовом экране не считаем автоматический push новым экраном.
  return steps > 0 || user ? 1 : 0;
}

// Передача между двумя документами. Читается один раз. Для SPA она не нужна.
function takeTransfer(onReturn: (timestamp: number) => void): number {
  try {
    const raw = sessionStorage.getItem(TRANSFER);
    sessionStorage.removeItem(TRANSFER);
    if (!raw) return 0;
    const prev = JSON.parse(raw);
    if (
      !Number.isSafeInteger(prev.steps) ||
      prev.steps < 0 ||
      !Number.isSafeInteger(prev.slot) ||
      prev.slot < 0 ||
      typeof prev.from !== "string" ||
      !Number.isFinite(prev.sent) ||
      Math.abs(Date.now() - prev.sent) > 60_000
    )
      return 0;
    const nav = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    // В WebKit запись Navigation Timing может появиться позже монтирования.
    const legacyType = nav ? undefined : performance.navigation?.type;
    const to = location.pathname;
    if (Number.isFinite(prev.backAt)) onReturn(prev.backAt);
    if (nav?.type === "reload" || legacyType === 1) return prev.from === to ? prev.steps : 0;
    if (nav?.type !== "navigate" && legacyType !== 0) return 0;

    const anchor = prev.link === to && Math.abs(performance.timeOrigin - prev.clicked) < 10_000;
    if (!anchor) {
      if (!document.referrer) return 0;
      const ref = new URL(document.referrer);
      if (ref.origin !== location.origin || ref.pathname !== prev.from) return 0;
    }
    const rule = intentFor(prev.from, to);
    if (rule) return rule === "screen" ? 1 : 0;
    // У реальной ссылки может обрезаться ветка «Вперёд». Длина при этом не растёт.
    if (!anchor && history.length === prev.slot + 1) return prev.steps;
    // Сравниваем момент начала навигации с нажатием, не с окончанием загрузки.
    const dt = performance.timeOrigin - prev.clicked;
    return pushSteps(prev.steps, prev.from, to, anchor || (dt >= -50 && dt < 1000));
  } catch {
    return 0;
  }
}

export async function closeWebview(): Promise<boolean> {
  try {
    const result: unknown = await invoke("/core/webview/close");
    return result !== false;
  } catch (error) {
    console.error("[MicroTop1] close failed", error);
    return false;
  }
}

export const goBack = () => window.history.back();

function install() {
  const h = window.history;
  const originalPush = h.pushState;
  const originalReplace = h.replaceState;
  const oldPush = Object.getOwnPropertyDescriptor(h, "pushState");
  const oldReplace = Object.getOwnPropertyDescriptor(h, "replaceState");
  let lastTap = -Infinity;
  function rememberTap(timestamp: number) {
    const age = Date.now() - timestamp;
    if (age >= 0 && age < TAP_GAP_MS) lastTap = performance.now() - age;
  }
  const initial = takeTransfer(rememberTap);
  // slot нужен только для полной загрузки после возврата в ветку с записями «Вперёд».
  let entry = readEntry() ?? { steps: initial, slot: Math.max(0, h.length - 1) };
  let path = location.pathname;
  let live = true;
  let gesture: Event | undefined;
  let link: string | undefined;
  let clicked = 0;
  let pending: "back" | "close" | undefined;
  let timer: number | undefined;
  let operation = 0;

  function stamp() {
    if (readEntry()) return;
    try {
      originalReplace.call(h, marked(h.state, entry), "");
    } catch (error) {
      // Сохраняем текущую позицию в памяти документа.
      console.warn("[MicroTop1] cannot mark entry", error);
    }
  }
  stamp();
  debug("mount", entry.steps);

  function onGesture(e: Event) {
    if (!e.isTrusted || !(e.target instanceof Element) || e.target.closest(BUTTON)) return;
    if (e instanceof KeyboardEvent && e.key !== "Enter" && e.key !== " ") return;
    gesture = e;
    link = undefined;
    if (
      !(e instanceof MouseEvent) ||
      e.type !== "click" ||
      e.button !== 0 ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey
    )
      return;
    clicked = Date.now();
    const a = e.target.closest<HTMLAnchorElement>("a[href]");
    if (!a || a.hasAttribute("download") || (a.target && a.target !== "_self")) return;
    if (a.origin === location.origin) link = a.pathname;
  }

  function onHide() {
    try {
      sessionStorage.setItem(
        TRANSFER,
        JSON.stringify({
          from: path,
          ...entry,
          sent: Date.now(),
          clicked,
          backAt: pending === "back" ? Date.now() - (performance.now() - lastTap) : undefined,
          link: gesture?.defaultPrevented ? undefined : link,
        }),
      );
    } catch {
      // Для SPA достаточно history.state.
    }
    gesture = undefined;
    link = undefined;
    clicked = 0;
  }

  // Оборачиваем фактические операции. В Reach 1.3.4 даже replace может дать PUSH.
  const push: History["pushState"] = function (this: History, data, title, url) {
    if (!live || this !== h) return originalPush.call(this, data, title, url);
    const from = location.pathname;
    const to = url == null || url === "" ? from : new URL(String(url), document.baseURI).pathname;
    const user =
      (!!gesture && gesture.eventPhase !== Event.NONE) ||
      (link === to && Date.now() - clicked < 10_000);
    const current = readEntry() ?? entry;
    const next = { steps: pushSteps(current.steps, from, to, user), slot: current.slot + 1 };
    originalPush.call(h, marked(data, next), title, url);
    entry = next;
    debug("push", entry.steps);
    path = location.pathname;
    gesture = undefined;
    link = undefined;
    clicked = 0;
  };

  const replace: History["replaceState"] = function (this: History, data, title, url) {
    if (!live || this !== h) return originalReplace.call(this, data, title, url);
    const current = readEntry() ?? entry;
    originalReplace.call(h, marked(data, current), title, url);
    entry = current;
    debug("replace", entry.steps);
    path = location.pathname;
  };

  function release() {
    operation++;
    pending = undefined;
    window.clearTimeout(timer);
  }

  function onPop() {
    const saved = readEntry();
    // Новая запись только с hash может появиться без вызова pushState.
    entry = saved ?? {
      steps: location.pathname === path && entry.steps > 0 ? entry.steps + 1 : 0,
      slot: Math.max(0, h.length - 1),
    };
    debug("pop", entry.steps);
    path = location.pathname;
    gesture = undefined;
    link = undefined;
    clicked = 0;
    if (saved === undefined) stamp();
    if (pending === "back") release();
  }

  function onShow(e: PageTransitionEvent) {
    if (!e.persisted) return;
    release();
    lastTap = -Infinity;
    takeTransfer(rememberTap);
    entry = readEntry() ?? entry;
    path = location.pathname;
  }

  function click() {
    const now = performance.now();
    clicked = 0;
    link = undefined;
    if (pending || now - lastTap < TAP_GAP_MS) return;
    lastTap = now;
    const distance = (readEntry() ?? entry).steps;
    const back = distance > 0 && distance < h.length;
    const id = ++operation;
    pending = back ? "back" : "close";
    debug(pending, distance);
    // Истечение таймера только разрешает повтор. Оно никогда не закрывает WebView.
    timer = window.setTimeout(() => {
      if (id !== operation) return;
      if (pending === "back") console.warn("[MicroTop1] no popstate after back");
      release();
    }, RETRY_MS);

    if (back) {
      try {
        if (distance === 1) goBack();
        else h.go(-distance);
      } catch (error) {
        release();
        console.error("[MicroTop1] back failed", error);
      }
      return;
    }
    void closeWebview().then((ok) => {
      debug(ok ? "bridge resolved" : "bridge failed", distance);
      if (!ok && id === operation) {
        lastTap = -Infinity;
        release();
      }
    });
  }

  function restore(
    name: "pushState" | "replaceState",
    fn: History["pushState"],
    descriptor?: PropertyDescriptor,
  ) {
    if (h[name] !== fn) return;
    if (descriptor) Object.defineProperty(h, name, descriptor);
    else Reflect.deleteProperty(h, name);
  }

  try {
    h.pushState = push;
    h.replaceState = replace;
  } catch (error) {
    restore("pushState", push, oldPush);
    restore("replaceState", replace, oldReplace);
    console.error("[MicroTop1] cannot observe history", error);
  }
  const inputs = ["click", "keydown", "pointerup", "touchend"];
  inputs.forEach((name) => window.addEventListener(name, onGesture, true));
  window.addEventListener("pagehide", onHide);
  window.addEventListener("pageshow", onShow);
  window.addEventListener("popstate", onPop, true);

  return {
    click,
    dispose() {
      live = false;
      release();
      inputs.forEach((name) => window.removeEventListener(name, onGesture, true));
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("popstate", onPop, true);
      restore("pushState", push, oldPush);
      restore("replaceState", replace, oldReplace);
    },
  };
}

let active: ReturnType<typeof install> | undefined;
let clients = 0;

export function trackNavigation() {
  if (!active) active = install();
  clients++;
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    if (--clients === 0) {
      active?.dispose();
      active = undefined;
    }
  };
}

export function handleNavigationClick() {
  active?.click();
}

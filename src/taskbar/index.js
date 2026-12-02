import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { formatResetCountdown } from "./format.js";

const params = new URLSearchParams(location.search);
const preview = params.has("preview");
const popupWindow = params.has("popup");
const isMacOS =
  params.get("platform") === "macos" ||
  (typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent || ""));
const popup = document.getElementById("popup");
const popupContent = popup.querySelector(".popup-content");
const metrics = document.getElementById("metrics");
let view = null;
let popupKind = null;
let barPopupKind = null;
let popupQueue = Promise.resolve();
let localError = "";
let blurTimer = null;
let lastPopupSize = null;
let activeCategory = "all";

function resolveMetricValue(metric) {
  return metric?.resetAt
    ? formatResetCountdown(metric.resetAt, view?.locale)
    : metric?.value;
}

function resetText(resetAt, suffix = "") {
  const countdown = formatResetCountdown(resetAt, view?.locale);
  return countdown === "--" ? "" : `${countdown}${suffix}`;
}

function updateLiveCountdowns() {
  if (!view) return;
  const en = view?.locale === "en";
  document.querySelectorAll("[data-reset-at]").forEach((el) => {
    const resetAt = el.dataset.resetAt;
    if (!resetAt) return;
    const next = resetText(resetAt, el.dataset.resetSuffix);
    if (el.textContent !== next) {
      el.textContent = next;
    }
  });
  document.querySelectorAll("[data-fetched-at]").forEach((el) => {
    const fetchedAt = el.dataset.fetchedAt;
    if (!fetchedAt) return;
    const next = formatRelativeUpdated(fetchedAt, en);
    if (el.textContent !== next) {
      el.textContent = next;
    }
  });
}

function showError(error) {
  localError = String(error?.message || error);
  document.body.dataset.error = "true";
  document.getElementById("account").textContent = "操作失败";
  document.getElementById("source").title = localError;
}

async function action(action, target) {
  try {
    await emitTo("main", "taskbar:action", { action, target });
  } catch (error) {
    showError(error);
  }
}

function enqueuePopup(task) {
  popupQueue = popupQueue.catch(() => {}).then(task);
  return popupQueue;
}

async function nextFrame() {
  if (typeof requestAnimationFrame === "function") {
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
}

function resetClosedPopupState() {
  popupKind = null;
  activeCategory = "all";
  lastPopupSize = null;
  popup.hidden = true;
  popup.style.visibility = "";
  popup.removeAttribute("data-kind");
}

function measurePopupBounds() {
  const width = 360;
  popup.classList.add("measuring");
  const bodyEl = popup.querySelector(".popup-body");
  const actionsEl = popup.querySelector(".popup-actions");
  const switcherEl = popup.querySelector(".switcher-bar");
  const cs = getComputedStyle(popup);
  const chromeY =
    (parseFloat(cs.paddingTop) || 0) +
    (parseFloat(cs.paddingBottom) || 0) +
    (parseFloat(cs.borderTopWidth) || 0) +
    (parseFloat(cs.borderBottomWidth) || 0);
  const partsSum =
    (bodyEl ? Math.max(bodyEl.scrollHeight, bodyEl.offsetHeight) : 0) +
    (actionsEl ? actionsEl.offsetHeight : 0) +
    (switcherEl ? switcherEl.offsetHeight : 0) +
    chromeY;
  const contentHeight = Math.max(popup.offsetHeight, partsSum);
  popup.classList.remove("measuring");
  const height =
    contentHeight > 0
      ? Math.max(60, Math.min(1200, Math.ceil(contentHeight + 2)))
      : 380;
  return { width, height };
}

async function syncPopupSize() {
  if (!popupWindow || !popupKind || popup.hidden) return;
  const { width, height } = measurePopupBounds();
  const sizeKey = `${width}x${height}`;
  if (lastPopupSize === sizeKey) return;
  lastPopupSize = sizeKey;
  await invoke("taskbar_popup", { open: true, height, width });
}

async function closePopup() {
  if (!popupWindow) {
    if (!barPopupKind) return;
    barPopupKind = null;
    metrics.setAttribute("aria-expanded", "false");
    await emitTo("taskbar-popup", "taskbar:popup-close");
    return;
  }
  if (!popupKind && popup.hidden) return;
  resetClosedPopupState();
  await invoke("taskbar_popup", { open: false });
  await emitTo("taskbar", "taskbar:popup-state", {
    open: false,
    kind: null,
  }).catch(() => {});
}

function button(label, onClick) {
  const result = document.createElement("button");
  result.type = "button";
  result.textContent = label;
  result.addEventListener("click", () => void onClick());
  return result;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function progressBar(percent) {
  const track = element("span", "usage-bar-track");
  track.setAttribute("aria-hidden", "true");
  const fill = element("span", "usage-bar-fill");
  fill.dataset.tone = percent <= 15 ? "low" : percent <= 40 ? "mid" : "ok";
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  track.append(fill);
  return track;
}

function buildSwitcher(categories, en) {
  const nav = element("div", "switcher-bar");
  nav.setAttribute("role", "group");
  nav.setAttribute("aria-label", en ? "Filter sources" : "筛选来源");
  const filters = [["all", en ? "All" : "全部"], ...categories];
  for (const [id, label] of filters) {
    const pill = button(label, () => {
      if (activeCategory === id) return;
      activeCategory = id;
      renderPopup({ resetScroll: true });
      void enqueuePopup(syncPopupSize).catch(showError);
    });
    pill.className = "switcher-pill";
    pill.dataset.popupFocus = `category:${id}`;
    pill.title = label;
    pill.setAttribute("aria-pressed", String(activeCategory === id));
    nav.append(pill);
  }
  return nav;
}

function formatRelativeUpdated(isoString, en) {
  const timestamp = Date.parse(isoString);
  if (!Number.isFinite(timestamp)) return "";
  const mins = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (mins === 0) return en ? "Just updated" : "刚刚更新";
  if (mins < 60) return en ? `${mins}m ago` : `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return en ? `${hours}h ago` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return en ? `${days}d ago` : `${days} 天前`;
}

function buildSourceMetric(bar, isRelay, en) {
  const metric = element("span", "source-metric");
  const reading = element("span", "source-metric-reading");
  const value = element("strong", "source-metric-value");
  if (
    bar.total &&
    bar.primaryValue &&
    bar.primaryValue !== "--" &&
    bar.value === `${bar.primaryValue} / ${bar.total}`
  ) {
    value.append(
      document.createTextNode(bar.primaryValue),
      element("span", "source-metric-total", ` / ${bar.total}`),
    );
  } else {
    value.textContent = bar.value;
  }
  if (bar.warning) {
    metric.dataset.warning = "true";
    value.dataset.warning = "true";
  }
  const label = isRelay && bar.percent !== null
    ? `${bar.label} ${bar.percent}%`
    : bar.label;
  reading.append(element("span", "source-metric-label", label), value);
  metric.append(reading);
  if (bar.percent !== null) metric.append(progressBar(bar.percent));
  const footer = element("span", "source-metric-footer");
  if (bar.subtext) footer.append(element("span", "", bar.subtext));
  if (bar.resetAt) {
    const suffix = en ? " until reset" : " 后重置";
    const reset = element("span", "source-metric-reset", resetText(bar.resetAt, suffix));
    reset.dataset.resetAt = bar.resetAt;
    reset.dataset.resetSuffix = suffix;
    footer.append(reset);
  } else if (bar.percent === 100) {
    footer.append(element("span", "source-metric-reset", en ? "Full" : "已满额"));
  }
  if (footer.childElementCount) metric.append(footer);
  return metric;
}

function buildSourceRow(source, en) {
  const row = button("", () => action("source", source.target));
  row.className = "source-row";
  row.dataset.sourceType = source.kind;
  row.dataset.popupFocus = `source:${JSON.stringify(source.target)}`;
  row.setAttribute("aria-pressed", String(source.active));
  row.title = source.error || `${source.label} · ${source.compact.summary}`;
  const header = element("span", "source-header");
  const identity = element("span", "source-identity");
  identity.append(element("span", "source-name", source.label));
  if (source.plan) identity.append(element("span", "source-plan", source.plan));
  header.append(identity);
  const relativeStatus = !source.status && source.active && source.fetchedAt;
  const status = source.status || (relativeStatus ? formatRelativeUpdated(source.fetchedAt, en) : "");
  if (status) {
    const statusEl = element("span", "source-status", status);
    if (relativeStatus) statusEl.dataset.fetchedAt = source.fetchedAt;
    header.append(statusEl);
  }
  row.append(header);

  const hasData = source.bars.some((bar) => bar.percent !== null || bar.value !== "--");
  if (source.error && !hasData) {
    row.append(element("span", "popup-error", source.error));
    return row;
  }

  const metrics = element("span", "source-metrics");
  metrics.append(...source.bars.map((bar) => buildSourceMetric(bar, source.kind === "siteKey", en)));
  row.append(metrics);
  return row;
}

function createSvgIcon(paths, viewBox = "0 0 16 16", strokeWidth = "1.5") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", strokeWidth);
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const spec of paths) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) {
      el.setAttribute(k, v);
    }
    svg.append(el);
  }
  return svg;
}

function gearIcon() {
  return createSvgIcon(
    [
      {
        tag: "path",
        attrs: {
          d: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z",
        },
      },
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
    ],
    "0 0 24 24",
    "1.9",
  );
}

function refreshIcon() {
  return createSvgIcon([
    {
      tag: "path",
      attrs: { d: "M13.5 8a5.5 5.5 0 1 1-1.5-3.8" },
    },
    { tag: "polyline", attrs: { points: "10.2 4.3 12.8 4.5 12.6 1.9" } },
  ]);
}

function quitIcon() {
  return createSvgIcon([
    { tag: "path", attrs: { d: "M8 2.2v5.3" } },
    {
      tag: "path",
      attrs: { d: "M4.4 4.2a5.3 5.3 0 1 0 7.2 0" },
    },
  ]);
}

function eyeIcon() {
  return createSvgIcon(
    [
      { tag: "path", attrs: { d: "M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" } },
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "3" } },
    ],
    "0 0 24 24",
    "1.9",
  );
}

function eyeOffIcon() {
  return createSvgIcon(
    [
      { tag: "path", attrs: { d: "M9.9 5.2A10.7 10.7 0 0 1 12 5c6.4 0 10 7 10 7a16.8 16.8 0 0 1-3.1 4" } },
      { tag: "path", attrs: { d: "M6.7 6.7C4 8.6 2 12 2 12s3.6 7 10 7a10.4 10.4 0 0 0 5.3-1.4" } },
      { tag: "path", attrs: { d: "M10.6 10.6a2 2 0 0 0 2.8 2.8" } },
      { tag: "path", attrs: { d: "m3 3 18 18" } },
    ],
    "0 0 24 24",
    "1.9",
  );
}

function renderPopup({ resetScroll = false } = {}) {
  popup.dataset.kind = popupKind || "";
  const en = view?.locale === "en";

  const body = document.createElement("div");
  body.className = "popup-body";

  const sources = view?.sources || [];
  const categories = new Map(sources.map(({ category, categoryLabel }) => [category, categoryLabel]));
  if (categories.size < 2 || !categories.has(activeCategory)) activeCategory = "all";
  for (const [category, label] of categories) {
    if (activeCategory !== "all" && activeCategory !== category) continue;
    const section = element("section", "source-section");
    if (activeCategory === "all") {
      section.append(element("h2", "source-heading", label));
    }
    const rows = sources.filter((source) => source.category === category);
    section.append(...rows.map((source) => buildSourceRow(source, en)));
    body.append(section);
  }

  if (localError) {
    const error = document.createElement("div");
    error.className = "popup-error";
    error.textContent = `${en ? "Operation failed" : "操作失败"}：${localError}`;
    body.append(error);
  }

  const hideAccount = Boolean(view?.hideAccount);
  const privacyLabel = hideAccount
    ? (en ? "Show accounts" : "显示账号")
    : (en ? "Hide accounts" : "隐藏账号");

  const actions = document.createElement("div");
  actions.className = "popup-actions";
  if (isMacOS) {
    const leftGroup = element("div", "mac-footer-left");
    const settingsBtn = button("", async () => {
      await enqueuePopup(closePopup);
      await action("settings");
    });
    settingsBtn.className = "mac-footer-btn";
    settingsBtn.append(gearIcon(), element("span", "", en ? "Settings" : "设置"));

    const refreshBtn = button("", () => action("refresh"));
    const refreshLabel = en ? "Refresh" : "刷新";
    refreshBtn.className = "mac-footer-btn mac-refresh-btn";
    refreshBtn.disabled = Boolean(view?.loading);
    refreshBtn.setAttribute("aria-label", refreshLabel);
    refreshBtn.title = refreshLabel;
    refreshBtn.dataset.popupFocus = "action:refresh";
    refreshBtn.append(refreshIcon(), element("span", "", refreshLabel));
    const privacyBtn = button("", () => action("togglePrivacy"));
    privacyBtn.className = "mac-footer-btn mac-privacy-btn";
    privacyBtn.setAttribute("aria-label", privacyLabel);
    privacyBtn.setAttribute("aria-pressed", String(hideAccount));
    privacyBtn.title = privacyLabel;
    privacyBtn.dataset.popupFocus = "action:togglePrivacy";
    privacyBtn.append(
      hideAccount ? eyeOffIcon() : eyeIcon(),
      element("span", "", hideAccount ? (en ? "Show" : "显示") : (en ? "Hide" : "隐藏")),
    );
    leftGroup.append(settingsBtn, refreshBtn, privacyBtn);

    const quitBtn = document.createElement("button");
    quitBtn.type = "button";
    quitBtn.className = "mac-icon-btn mac-quit-btn";
    quitBtn.setAttribute("aria-label", en ? "Quit" : "退出");
    quitBtn.title = en ? "Quit CodexWidget" : "退出 CodexWidget";
    quitBtn.append(quitIcon());
    quitBtn.addEventListener("click", () => {
      void enqueuePopup(closePopup).then(() => action("quit"));
    });

    actions.append(leftGroup, quitBtn);
  } else {
    const privacyBtn = button(privacyLabel, () => action("togglePrivacy"));
    privacyBtn.className = "action-btn";
    privacyBtn.dataset.popupFocus = "action:togglePrivacy";
    privacyBtn.setAttribute("aria-pressed", String(hideAccount));
    actions.append(privacyBtn);
    const actionItems = [
      [en ? "Settings" : "设置", "settings"],
      [en ? "Exit taskbar mode" : "退出任务栏模式", "disable"],
    ];
    actionItems.forEach(([label, name]) => {
      const btn = button(label, async () => {
        await enqueuePopup(closePopup);
        await action(name);
      });
      btn.className = "action-btn";
      actions.append(btn);
    });
  }
  const focusedKey = document.activeElement?.dataset.popupFocus;
  const scrollTop = resetScroll ? 0 : (popupContent.querySelector(".popup-body")?.scrollTop ?? 0);
  const switcherScroll = popupContent.querySelector(".switcher-bar")?.scrollLeft ?? 0;
  const switcher = categories.size > 1 ? buildSwitcher(categories, en) : null;
  popupContent.replaceChildren(...(switcher ? [switcher] : []), body, actions);
  if (switcher) switcher.scrollLeft = switcherScroll;
  body.scrollTop = scrollTop;
  if (focusedKey) {
    const controls = popupContent.querySelectorAll("[data-popup-focus]");
    const focused = Array.from(controls).find((control) => control.dataset.popupFocus === focusedKey);
    (focused || popup).focus({ preventScroll: true });
  }
}

async function togglePopup() {
  const kind = "sources";
  if (!popupWindow) {
    await emitTo("taskbar-popup", "taskbar:popup-toggle", { kind });
    return;
  }
  if (popupKind === kind) {
    await closePopup();
    return;
  }
  popupKind = kind;
  lastPopupSize = null;
  renderPopup();
  popup.style.visibility = "hidden";
  popup.hidden = false;
  const { width, height } = measurePopupBounds();
  lastPopupSize = `${width}x${height}`;
  void action("preloadSources");
  await invoke("taskbar_popup", { open: true, height, width });
  if (popupKind !== kind || popup.hidden) return;
  await emitTo("taskbar", "taskbar:popup-state", { open: true, kind }).catch(
    () => {},
  );
  await nextFrame();
  if (popupKind !== kind || popup.hidden) return;
  popup.style.visibility = "";
  popup.tabIndex = -1;
  popup.focus({ preventScroll: true });
}

function applyGlassOpacity(opacity) {
  const val = Math.max(10, Math.min(100, Number(opacity) || 50));
  const alpha2 = (val / 100).toFixed(2);
  const alpha1 = ((val * 0.88) / 100).toFixed(2);
  document.documentElement.style.setProperty("--glass-tint-alpha-1", alpha1);
  document.documentElement.style.setProperty("--glass-tint-alpha-2", alpha2);
}

function render(data) {
  view = data;
  if (typeof data?.glassOpacity === "number") {
    applyGlassOpacity(data.glassOpacity);
  }
  document.documentElement.lang = data.locale === "en" ? "en" : "zh-CN";
  if (popupWindow) {
    document.body.dataset.loading = String(Boolean(data.loading));
    if (popupKind && !popup.hidden) {
      renderPopup();
      void enqueuePopup(() => syncPopupSize()).catch(showError);
    }
    return;
  }
  document.getElementById("site").textContent = data.site;
  document.getElementById("account").textContent = data.status || data.account;
  document.getElementById("source").title =
    `${data.site} · ${data.account} — ${data.locale === "en" ? "Click to switch source" : "单击切换下一来源"}`;
  document.body.dataset.loading = String(Boolean(data.loading));
  document.body.dataset.error = String(Boolean(data.error));
  document.getElementById("refresh").disabled = Boolean(data.loading);
  metrics.setAttribute("aria-label", data.locale === "en" ? "View usage and switch source" : "查看用量和切换来源");
  metrics.title = metrics.getAttribute("aria-label");
  metrics.replaceChildren(
    ...data.metrics.map((metric) => {
      const item = document.createElement("span");
      item.className = "metric";
      item.dataset.warning = String(Boolean(metric.warning));
      const label = document.createElement("span");
      label.className = "label";
      label.textContent = metric.label;
      const value = document.createElement("span");
      value.className = "value";
      const displayValue = resolveMetricValue(metric);
      value.textContent = displayValue;
      if (metric.resetAt) value.dataset.resetAt = metric.resetAt;
      item.append(label, value);
      return item;
    }),
  );
}

function startCountdownLoop() {
  setInterval(updateLiveCountdowns, 15000);
}

async function startPopupWindow() {
  document.body.dataset.popupWindow = "true";
  if (isMacOS) {
    document.body.dataset.platform = "macos";
  }
  startCountdownLoop();
  void invoke("get_settings")
    .then((settings) => {
      if (typeof settings?.glassOpacity === "number") {
        applyGlassOpacity(settings.glassOpacity);
      }
    })
    .catch(() => {});
  await listen("taskbar:update", (event) => render(event.payload));
  await listen("taskbar:opacity", (event) => {
    if (typeof event.payload?.opacity === "number") {
      applyGlassOpacity(event.payload.opacity);
    }
  });
  await listen("taskbar:popup-toggle", () => {
    void enqueuePopup(() => togglePopup()).catch(showError);
  });
  await listen("taskbar:popup-close", () => {
    void enqueuePopup(() => closePopup()).catch(showError);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      void enqueuePopup(() => closePopup()).catch(showError);
      return;
    }
    if (!popupKind || popup.hidden) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = Array.from(popupContent.querySelectorAll(".source-row"));
      if (!rows.length) return;
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const currentIndex = rows.indexOf(document.activeElement);
      let nextIndex;
      if (currentIndex >= 0) {
        nextIndex = (currentIndex + delta + rows.length) % rows.length;
      } else {
        const activeIndex = rows.findIndex((row) => row.getAttribute("aria-pressed") === "true");
        nextIndex = activeIndex >= 0
          ? (rows.length > 1 ? (activeIndex + delta + rows.length) % rows.length : 0)
          : (delta > 0 ? 0 : rows.length - 1);
      }
      const nextRow = rows[nextIndex];
      nextRow.focus();
      nextRow.scrollIntoView({ block: "nearest" });
      return;
    }
    if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      document.activeElement?.classList.contains("switcher-pill")
    ) {
      const pills = Array.from(popupContent.querySelectorAll(".switcher-pill"));
      if (pills.length < 2) return;
      event.preventDefault();
      const index = pills.indexOf(document.activeElement);
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const nextPill = pills[(index + delta + pills.length) % pills.length];
      nextPill.focus();
      nextPill.click();
    }
  });
  await getCurrentWindow().onFocusChanged(({ payload: focused }) => {
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
    // 稍作缓冲再核对系统前台窗口：点中底栏触发按钮时保持交由底栏切换，点中外部应用时立即收起。
    if (!focused && popupKind) {
      blurTimer = setTimeout(() => {
        void enqueuePopup(async () => {
          if (!popupKind) return;
          const closed = await invoke("taskbar_popup_blur_close");
          if (closed) {
            resetClosedPopupState();
          }
        }).catch(showError);
      }, 60);
    }
  });
  await emitTo("main", "taskbar:ready");
}

async function start() {
  if (preview) {
    document.body.classList.add("preview");
    return;
  }
  if (popupWindow) {
    await startPopupWindow();
    return;
  }
  document.body.dataset.docked = "true";
  startCountdownLoop();
  void invoke("get_settings")
    .then((settings) => {
      if (typeof settings?.glassOpacity === "number") {
        applyGlassOpacity(settings.glassOpacity);
      }
    })
    .catch(() => {});
  await listen("taskbar:update", (event) => render(event.payload));
  await listen("taskbar:opacity", (event) => {
    if (typeof event.payload?.opacity === "number") {
      applyGlassOpacity(event.payload.opacity);
    }
  });
  await listen("taskbar:placement", (event) => {
    document.body.dataset.docked = String(event.payload.docked);
    document.body.dataset.snap = String(event.payload.snap);
    if (event.payload.message)
      document.getElementById("grip").title = event.payload.message;
  });
  await listen("taskbar:popup-state", (event) => {
    barPopupKind = event.payload?.open ? event.payload.kind || null : null;
    metrics.setAttribute("aria-expanded", String(barPopupKind === "sources"));
  });
  document
    .getElementById("source")
    .addEventListener("click", () => void action("next"));
  metrics.addEventListener(
    "click",
    () => void togglePopup().catch(showError),
  );
  document
    .getElementById("refresh")
    .addEventListener("click", () => void action("refresh"));
  document.getElementById("grip").addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const x = event.clientX;
    const y =
      event.clientY -
      document.getElementById("taskbar").getBoundingClientRect().top;
    void closePopup()
      .then(() => invoke("taskbar_drag", { x, y }))
      .catch(showError);
  });
  document
    .getElementById("grip")
    .addEventListener(
      "dblclick",
      () => void invoke("taskbar_redock").catch(showError),
    );
  document.getElementById("grip").addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void invoke("taskbar_redock").catch(showError);
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (barPopupKind && !event.target.closest("#metrics, #grip")) {
      void closePopup().catch(showError);
    }
  });
  document.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    void togglePopup().catch(showError);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") void closePopup().catch(showError);
  });
  await emitTo("main", "taskbar:ready");
}

start().catch(showError);

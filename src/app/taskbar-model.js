const finite = (value) => typeof value === "number" && Number.isFinite(value);
const money = (value, unit = "USD") => finite(value) ? `${unit === "USD" ? "$" : unit === "CNY" ? "¥" : `${unit} `}${value.toFixed(2)}` : "--";
const popupSourceOrder = { siteKey: 0, antigravity: 1, official: 2 };
export function maskAccountText(text) {
  const value = String(text ?? "").trim();
  if (!value) return "";
  const maskSegment = (segment) => {
    const chars = Array.from(segment);
    if (chars.length <= 1) return "*";
    if (chars.length === 2) return `${chars[0]}***`;
    if (chars.length === 3) return `${chars[0]}***${chars[2]}`;
    return `${chars.slice(0, 2).join("")}***${chars[chars.length - 1]}`;
  };
  const maskHost = (host) => {
    const chars = Array.from(host);
    if (chars.length <= 1) return "*";
    if (chars.length === 2) return `${chars[0]}***`;
    return `${chars[0]}***${chars[chars.length - 1]}`;
  };
  const at = value.indexOf("@");
  if (at > 0 && at < value.length - 1 && !/\s/.test(value)) {
    const local = value.slice(0, at);
    const domain = value.slice(at + 1);
    const dot = domain.lastIndexOf(".");
    if (dot > 0 && dot < domain.length - 1) {
      return `${maskSegment(local)}@${maskHost(domain.slice(0, dot))}${domain.slice(dot)}`;
    }
    return `${maskSegment(local)}@${maskSegment(domain)}`;
  }
  const chars = Array.from(value);
  if (chars.length === 1) return "*";
  if (chars.length === 2) return `${chars[0]}*`;
  if (chars.length === 3) return `${chars[0]}*${chars[2]}`;
  if (chars.length <= 5) return `${chars[0]}***${chars[chars.length - 1]}`;
  return `${chars.slice(0, 2).join("")}***${chars[chars.length - 1]}`;
}

export function targetKey(target) {
  if (target?.type === "siteKey") return `${target.siteId}:${target.keyId}`;
  if (target?.type === "antigravity") return `antigravity:${target.accountId}`;
  return "official";
}

export function sameTarget(a, b) {
  return a?.type === b?.type && targetKey(a) === targetKey(b);
}

function windowMetric(window, fallback, en) {
  const mins = window?.windowDurationMins;
  const period = mins === 300 ? "5h" : mins === 10080 ? (en ? "Week" : "周") : fallback;
  return {
    label: `${period}${en ? " left" : "剩余"}`,
    value: finite(window?.remainingPercent) ? `${window.remainingPercent}%` : "--",
    warning: finite(window?.remainingPercent) && window.remainingPercent <= 10,
    detail: window?.resetsAt ? `${en ? "Resets" : "重置时间"}：${new Date(window.resetsAt).toLocaleString()}` : "",
  };
}

function metricsFor(target, quota, en) {
  const credit = quota?.credits;
  if (target?.type === "antigravity") return [
    windowMetric(quota?.primary, "5h", en),
    windowMetric(quota?.secondary, en ? "Week" : "周", en),
  ];
  if (!target || target.type === "official") return [
    windowMetric(quota?.primary, "5h", en),
    windowMetric(quota?.secondary, en ? "Week" : "周", en),
    { label: en ? "Plan" : "套餐", value: quota?.planType || "--" },
    { label: en ? "Resets in" : "距重置", value: quota?.resetsAt ? new Date(quota.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--", resetAt: quota?.resetsAt || "" },
  ];
  const wallet = credit?.isUnrestricted || credit?.subType === "unrestricted" || credit?.limit == null;
  return [
    { label: en ? "Today" : "今日消耗", value: money(credit?.todayCost, credit?.currency) },
    { label: wallet ? (en ? "Balance" : "余额") : (en ? "Cycle left" : "周期剩余"), value: money(wallet ? credit?.balance ?? credit?.remaining : credit?.remaining, credit?.currency), warning: credit?.isValid === false },
    wallet ? { label: en ? "Billing" : "计费模式", value: en ? "Usage" : "按量" } : windowMetric(quota?.secondary, en ? "Cycle" : "周期", en),
    { label: en ? "Resets in" : "距重置", value: quota?.resetsAt ? new Date(quota.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--", resetAt: quota?.resetsAt || "" },
  ];
}

function barsFor(target, quota, en) {
  if (target.type === "official" || target.type === "antigravity") {
    const prefix = target.type === "antigravity" ? "Gemini " : "";
    return [
      [en ? "5h remaining" : "5h 剩余", quota?.primary],
      [en ? "Weekly remaining" : "周剩余", quota?.secondary],
    ].map(([label, window]) => {
      const percent = finite(window?.remainingPercent) ? window.remainingPercent : null;
      return {
        label: prefix + label,
        value: percent === null ? "--" : `${percent}%`,
        percent,
        resetAt: window?.resetsAt || "",
        warning: percent !== null && percent <= 15,
      };
    });
  }

  const credit = quota?.credits;
  const wallet = credit?.isUnrestricted || credit?.subType === "unrestricted" || credit?.limit == null;
  const percent = !wallet && finite(quota?.secondary?.remainingPercent)
    ? quota.secondary.remainingPercent
    : null;
  const remainingText = money(wallet ? credit?.balance ?? credit?.remaining : credit?.remaining, credit?.currency);
  const totalText = !wallet && finite(credit?.limit) && credit.limit > 0
    ? money(credit.limit, credit?.currency)
    : "";
  const value = totalText && remainingText !== "--" ? `${remainingText} / ${totalText}` : remainingText;
  const today = `${en ? "Today" : "今日消耗"} ${money(credit?.todayCost, credit?.currency)}`;
  return [{
    label: wallet ? (en ? "Balance" : "当前余额") : (en ? "Cycle left" : "周期剩余"),
    value,
    primaryValue: remainingText,
    total: totalText,
    percent,
    resetAt: wallet ? "" : quota?.resetsAt || quota?.secondary?.resetsAt || "",
    subtext: wallet && credit ? `${today} · ${en ? "Usage" : "按量计费"}` : today,
    warning: credit?.isValid === false || (percent !== null && percent <= 15),
  }];
}

function compactFor(target, quota, cached, bars, en) {
  const percentages = bars.map((bar) => bar.percent).filter(finite);
  const headroomPercent = percentages.length ? Math.min(...percentages) : null;
  const warning = bars.some((bar) => bar.warning);
  if (!quota) {
    const summary = cached.error
      ? (en ? "Read failed" : "读取失败")
      : cached.loading ? (en ? "Loading" : "读取中") : "--";
    return { headroomPercent, rightText: "--", summary, warning };
  }
  if (target.type === "official" || target.type === "antigravity") {
    return {
      headroomPercent,
      rightText: headroomPercent === null ? "--" : `${headroomPercent}%`,
      summary: `5h ${bars[0].value} · ${en ? "W" : "周"} ${bars[1].value}`,
      warning,
    };
  }
  const [bar] = bars;
  const today = money(quota.credits?.todayCost, quota.credits?.currency);
  const quotaLabel = headroomPercent === null ? bar.label : `${bar.label} ${headroomPercent}%`;
  return {
    headroomPercent,
    rightText: bar.value,
    summary: `${quotaLabel} · ${en ? "Today" : "今"} ${today}`,
    warning,
  };
}

export function buildTaskbarView(state, sources = []) {
  const settings = state.settings || {};
  const active = settings.activeTarget || { type: "official" };
  const site = settings.sites?.find((item) => item.id === active.siteId);
  const key = site?.keys?.find((item) => item.id === active.keyId);
  const isAntigravity = active.type === "antigravity";
  const activeSource = sources.find(({ target }) => sameTarget(target, active));
  const en = settings.locale === "en";
  const hideAccount = settings.hideAccount === true;
  const cacheFor = (target) => state.sourceQuotas?.[targetKey(target)] || {};
  const activeCache = cacheFor(active);
  const activeQuota =
    activeCache.quota ||
    (state.quotaTarget
      ? sameTarget(state.quotaTarget, active)
        ? state.quota
        : null
      : state.quota);
  const activeError = activeCache.error || state.errors?.quota;
  const activeLoading = activeCache.loading || state.loading;
  const sourceViews = sources.map(({ email, ...source }) => {
    const cached = cacheFor(source.target);
    const quota = sameTarget(source.target, active) ? activeQuota : cached.quota;
    const kind = source.target.type;
    const bars = barsFor(source.target, quota, en);
    const rawLabel = kind === "antigravity" && email ? email : source.label;
    const label = hideAccount && kind !== "official" ? maskAccountText(rawLabel) : rawLabel;
    return {
      ...source,
      kind,
      label,
      category: source.category ?? (kind === "siteKey" ? `site:${source.target.siteId}` : kind === "official" ? "codex" : kind),
      categoryLabel: source.categoryLabel || (kind === "official" ? "Codex" : kind === "antigravity" ? "Antigravity" : source.group || (en ? "Relay" : "中转站")),
      plan: kind === "official" ? quota?.planType : "",
      error: cached.error || "",
      status: cached.error ? (quota ? "缓存" : "读取失败") : cached.loading ? "读取中" : "",
      fetchedAt: quota?.fetchedAt || "",
      bars,
      compact: compactFor(source.target, quota, cached, bars, en),
      metrics: metricsFor(source.target, quota, en),
    };
  });
  const rawAccount = active.type === "official" ? activeQuota?.planType || "Codex" : isAntigravity ? activeSource?.label || "Antigravity" : key?.name || "Key";
  return {
    enabled: settings.taskbarEnabled === true,
    hideAccount,
    locale: en ? "en" : "zh",
    sourceType: active.type,
    site: active.type === "official" ? (en ? "Official" : "官方") : isAntigravity ? "Antigravity" : site?.name || "中转站",
    account: hideAccount && active.type !== "official" ? maskAccountText(rawAccount) : rawAccount,
    status: activeError ? (activeQuota ? "缓存" : "读取失败") : activeLoading ? "读取中" : "",
    error: activeError || "",
    loading: activeLoading,
    metrics: metricsFor(active, activeQuota, en),
    sources: sourceViews.sort((a, b) => popupSourceOrder[a.kind] - popupSourceOrder[b.kind]),
    glassOpacity:
      typeof settings.glassOpacity === "number" ? settings.glassOpacity : 50,
  };
}

function truncateName(text, max = 12) {
  const value = String(text || "");
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function formatMenubarTitle(view) {
  if (!view) return "";
  const en = view.locale === "en";
  const official = view.site === "官方" || view.site === "Official";
  const name = official
    ? view.site
    : truncateName(view.account || view.site || "Key", 12);
  const metrics = Array.isArray(view.metrics) ? view.metrics : [];
  const hasValue = (metric) => Boolean(metric?.value && metric.value !== "--");
  const parts = [];
  if (official || view.sourceType === "antigravity") {
    if (hasValue(metrics[0])) parts.push(`5h ${metrics[0].value}`);
    if (hasValue(metrics[1]))
      parts.push(`${en ? "W" : "周"} ${metrics[1].value}`);
  } else {
    const [today, balance] = metrics;
    const wallet =
      balance?.label === "余额" || balance?.label === "Balance";
    const prefix = wallet ? (en ? "Bal " : "余") : en ? "Left " : "剩";
    if (hasValue(balance)) parts.push(`${prefix}${balance.value}`);
    if (hasValue(today)) parts.push(`${en ? "Today " : "今"}${today.value}`);
  }
  if (parts.length > 0) return [name, ...parts].join(" · ");
  if (view.loading) return `${name} · ${en ? "Loading" : "读取中"}`;
  if (view.error) return `${name} · ${en ? "Error" : "读取失败"}`;
  return `${name} · --`;
}

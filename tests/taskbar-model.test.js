import { describe, expect, it } from "vitest";
import { buildTaskbarView, formatMenubarTitle, maskAccountText } from "../src/app/taskbar-model.js";

describe("buildTaskbarView", () => {
  it("maps official windows into taskbar metrics", () => {
    const resetsAt = "2026-11-20T12:00:00Z";
    const view = buildTaskbarView({
      settings: { taskbarEnabled: true, activeTarget: { type: "official" }, sites: [] },
      quota: { planType: "plus", primary: { remainingPercent: 83, windowDurationMins: 300, resetsAt }, secondary: { remainingPercent: 61, windowDurationMins: 10080, resetsAt } },
    });
    expect(view.metrics.map(({ value }) => value)).toEqual(["83%", "61%", "plus", "--"]);
    for (const metric of view.metrics.slice(0, 2)) {
      expect(metric.resetAt).toBeUndefined();
      expect(metric.detail).toContain("重置时间");
    }
    expect(view.enabled).toBe(true);
  });

  it("keeps relay weekly percentages separate from reset countdowns in active and cached sources", () => {
    const target = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const cachedTarget = { ...target, keyId: "k2" };
    const resetsAt = "2026-11-20T12:00:00Z";
    const quota = {
      credits: { type: "sub2api", limit: 125, remaining: 21.89, todayCost: 1.87 },
      secondary: { remainingPercent: 18, windowDurationMins: 10080, resetsAt },
      resetsAt,
    };
    const view = buildTaskbarView({
      settings: { activeTarget: target },
      quota,
      sourceQuotas: { "s1:k2": { quota } },
    }, [{ target }, { target: cachedTarget }]);
    for (const metrics of [view.metrics, ...view.sources.map((source) => source.metrics)]) {
      expect(metrics[2]).toMatchObject({ label: "周剩余", value: "18%" });
      expect(metrics[2].resetAt).toBeUndefined();
      expect(metrics[2].detail).toContain("重置时间");
      expect(metrics[3]).toMatchObject({ label: "距重置", resetAt: resetsAt });
    }
  });

  it("shows relay wallet balances without a fake cycle limit", () => {
    const target = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const view = buildTaskbarView({
      settings: { activeTarget: target, sites: [{ id: "s1", name: "Relay", keys: [{ id: "k1", name: "Main" }] }] },
      quota: { credits: { type: "sub2api", isUnrestricted: true, balance: 12.5, todayCost: 1.25, currency: "USD" } },
    });
    expect(view.site).toBe("Relay");
    expect(view.account).toBe("Main");
    expect(view.metrics.map(({ value }) => value).slice(0, 3)).toEqual(["$1.25", "$12.50", "按量"]);
  });

  it("keeps cached source data and displays its read error", () => {
    const target = { type: "official" };
    const resetsAt = "2026-11-20T12:00:00Z";
    const view = buildTaskbarView({
      settings: { activeTarget: target, sites: [] },
      errors: { quota: "temporarily unavailable" },
      quota: { planType: "plus", resetsAt },
      sourceQuotas: { official: { quota: { planType: "plus", resetsAt }, error: "temporarily unavailable" } },
    }, [{ label: "Official", target, active: true }]);
    expect(view.status).toBe("缓存");
    expect(view.sources[0].error).toBe("temporarily unavailable");
    expect(view.metrics[3].resetAt).toBe(resetsAt);
  });

  it("uses the active source cache instead of leaking the previous source quota", () => {
    const official = { type: "official" };
    const relay = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const view = buildTaskbarView({
      settings: { activeTarget: relay, sites: [{ id: "s1", name: "Relay", keys: [{ id: "k1", name: "Main" }] }] },
      quota: { planType: "plus", primary: { remainingPercent: 99, windowDurationMins: 300 } },
      sourceQuotas: {
        official: { quota: { planType: "plus", primary: { remainingPercent: 99, windowDurationMins: 300 } } },
        "s1:k1": { quota: { credits: { balance: 12.5, todayCost: 1.25, currency: "USD" } } },
      },
    }, [{ target: official }, { target: relay }]);

    expect(view.site).toBe("Relay");
    expect(view.metrics[0].value).toBe("$1.25");
    expect(view.sources.find((source) => source.kind === "official").metrics[0].value).toBe("99%");
  });

  it("orders popup categories as relays, Antigravity, then official Codex", () => {
    const official = { type: "official" };
    const view = buildTaskbarView({ settings: { activeTarget: official } }, [
      { target: official, label: "官方 Codex CLI", active: true },
      { target: { type: "antigravity", accountId: "a" }, label: "个人" },
      { target: { type: "siteKey", siteId: "s1", keyId: "k1" }, label: "主 Key", group: "站点 A" },
      { target: { type: "siteKey", siteId: "s1", keyId: "k2" }, label: "备用 Key", group: "站点 A" },
      { target: { type: "siteKey", siteId: "s2", keyId: "k1" }, label: "团队 Key", group: "站点 B" },
    ]);

    expect([...new Set(view.sources.map(({ categoryLabel }) => categoryLabel))])
      .toEqual(["站点 A", "站点 B", "Antigravity", "Codex"]);
    expect(view.sources.map(({ label }) => label))
      .toEqual(["主 Key", "备用 Key", "团队 Key", "个人", "官方 Codex CLI"]);
    expect(view.sources.find(({ active }) => active)?.target).toEqual(official);
  });

  it("keeps the two Codex reset times and summarizes the tighter window", () => {
    const target = { type: "official" };
    const firstReset = "2026-12-01T20:00:00Z";
    const nextReset = "2026-12-07T20:00:00Z";
    const { sources: [source] } = buildTaskbarView({
      settings: { activeTarget: target },
      quota: {
        primary: { remainingPercent: 82, resetsAt: firstReset },
        secondary: { remainingPercent: 0, resetsAt: nextReset },
      },
    }, [{ target }]);
    expect(source.category).toBe("codex");
    expect(source.categoryLabel).toBe("Codex");
    expect(source.bars.map(({ percent, resetAt }) => [percent, resetAt])).toEqual([
      [82, firstReset], [0, nextReset],
    ]);
    expect(source.compact).toMatchObject({ headroomPercent: 0, summary: "5h 82% · 周 0%", warning: true });
  });

  it("shows Antigravity emails in the popup and the selected account note in the menu bar", () => {
    const target = { type: "antigravity", accountId: "personal" };
    const other = { type: "antigravity", accountId: "work" };
    const reset = "2026-12-01T20:00:00Z";
    const view = buildTaskbarView({
      settings: { activeTarget: target },
      sourceQuotas: {
        "antigravity:personal": { quota: { primary: { remainingPercent: 72, resetsAt: reset } } },
        "antigravity:work": { quota: { secondary: { remainingPercent: 0 } } },
      },
    }, [
      { target, label: "个人", email: "personal@example.com", active: true },
      { target: other, label: "工作", email: "work@example.com" },
    ]);

    expect(view.account).toBe("个人");
    expect(view.sources.map(({ label }) => label)).toEqual(["personal@example.com", "work@example.com"]);
    expect(view.sources.map(({ categoryLabel }) => categoryLabel)).toEqual(["Antigravity", "Antigravity"]);
    expect(view.sources[0].bars[0]).toMatchObject({ label: "Gemini 5h 剩余", value: "72%", resetAt: reset });
    expect(view.sources[0].bars[1].value).toBe("--");
    expect(view.sources[1].compact).toMatchObject({ summary: "5h -- · 周 0%", warning: true });
    expect(formatMenubarTitle(view)).toBe("个人 · 5h 72%");
  });

  it("shows a progress bar only for relays with a cycle limit", () => {
    const target = { type: "siteKey", siteId: "relay", keyId: "main" };
    const sourceFor = (credits, secondary) => buildTaskbarView({
      settings: { activeTarget: target },
      quota: { credits, secondary },
    }, [{ target, group: "Relay" }]).sources[0];
    const cycle = sourceFor({ limit: 125, remaining: 119.08, todayCost: 0 }, { remainingPercent: 95 });
    expect(cycle.category).toBe("site:relay");
    expect(cycle.categoryLabel).toBe("Relay");
    expect(cycle.bars[0]).toMatchObject({
      percent: 95,
      value: "$119.08 / $125.00",
      primaryValue: "$119.08",
      total: "$125.00",
    });
    expect(cycle.compact).toMatchObject({ headroomPercent: 95, rightText: "$119.08 / $125.00" });
    const wallet = sourceFor({ isUnrestricted: true, balance: 12.5, todayCost: 1.25 });
    expect(wallet.bars[0]).toMatchObject({ percent: null, value: "$12.50", total: "" });
    expect(wallet.compact).toMatchObject({ headroomPercent: null, rightText: "$12.50" });
  });

  it("masks emails and short account names when hideAccount is enabled", () => {
    expect(maskAccountText("demo-user1@example.com")).toBe("de***1@e***e.com");
    expect(maskAccountText("second-user7@example.net")).toBe("se***7@e***e.net");
    expect(maskAccountText("ab@ex.com")).toBe("a***@e***.com");
    expect(maskAccountText("SY")).toBe("S*");
    expect(maskAccountText("ZJS")).toBe("Z*S");
    expect(maskAccountText("公司自用")).toBe("公***用");
    expect(maskAccountText("demo-user1")).toBe("de***1");
  });

  it("hides non-official account identifiers in popup and menubar while keeping site groups visible", () => {
    const agTarget = { type: "antigravity", accountId: "p1" };
    const relayTarget = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const officialTarget = { type: "official" };
    const view = buildTaskbarView({
      settings: { activeTarget: agTarget, hideAccount: true },
      sourceQuotas: {
        "antigravity:p1": { quota: { primary: { remainingPercent: 72 } } },
        "s1:k1": { quota: { credits: { limit: 100, remaining: 66.59, todayCost: 0.17 }, secondary: { remainingPercent: 67 } } },
        official: { quota: { planType: "plus", primary: { remainingPercent: 100 } } },
      },
    }, [
      { target: agTarget, label: "demo-user1", email: "demo-user1@example.com", active: true },
      { target: relayTarget, label: "SY", group: "FCodex" },
      { target: officialTarget, label: "官方 Codex CLI" },
    ]);

    expect(view.hideAccount).toBe(true);
    expect(view.account).toBe("de***1");
    expect(formatMenubarTitle(view)).toBe("de***1 · 5h 72%");
    expect(view.sources.find((item) => item.kind === "siteKey")).toMatchObject({
      categoryLabel: "FCodex",
      label: "S*",
    });
    expect(view.sources.find((item) => item.kind === "antigravity").label).toBe("de***1@e***e.com");
    expect(view.sources.find((item) => item.kind === "official").label).toBe("官方 Codex CLI");
  });

  it("includes glassOpacity from settings or defaults to 50", () => {
    const defaultView = buildTaskbarView({ settings: {} });
    expect(defaultView.glassOpacity).toBe(50);

    const customView = buildTaskbarView({ settings: { glassOpacity: 75 } });
    expect(customView.glassOpacity).toBe(75);
  });
});

describe("formatMenubarTitle", () => {
  it("formats official, cycle relay, and wallet relay quotas concisely", () => {
    const officialView = buildTaskbarView({
      settings: { activeTarget: { type: "official" }, sites: [] },
      quota: {
        planType: "plus",
        primary: { remainingPercent: 83, windowDurationMins: 300 },
        secondary: { remainingPercent: 61, windowDurationMins: 10080 },
      },
    });
    expect(formatMenubarTitle(officialView)).toBe("官方 · 5h 83% · 周 61%");

    const cycleTarget = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const cycleView = buildTaskbarView({
      settings: {
        activeTarget: cycleTarget,
        sites: [{ id: "s1", name: "fcodex", keys: [{ id: "k1", name: "公司自用" }] }],
      },
      quota: {
        credits: { type: "sub2api", limit: 125, remaining: 119.08, todayCost: 0 },
        secondary: { remainingPercent: 95, windowDurationMins: 10080 },
      },
    });
    expect(formatMenubarTitle(cycleView)).toBe("公司自用 · 剩$119.08 · 今$0.00");

    const walletTarget = { type: "siteKey", siteId: "s1", keyId: "k2" };
    const walletView = buildTaskbarView({
      settings: {
        activeTarget: walletTarget,
        sites: [{ id: "s1", name: "Relay", keys: [{ id: "k2", name: "Main" }] }],
      },
      quota: {
        credits: { type: "sub2api", isUnrestricted: true, balance: 12.5, todayCost: 1.25, currency: "USD" },
      },
    });
    expect(formatMenubarTitle(walletView)).toBe("Main · 余$12.50 · 今$1.25");
  });

  it("handles loading, errors, and long key name truncation", () => {
    const loadingView = buildTaskbarView({
      settings: { activeTarget: { type: "official" }, sites: [] },
      loading: true,
    });
    expect(formatMenubarTitle(loadingView)).toBe("官方 · 读取中");

    const errorView = buildTaskbarView({
      settings: { activeTarget: { type: "official" }, sites: [] },
      errors: { quota: "failed" },
    });
    expect(formatMenubarTitle(errorView)).toBe("官方 · 读取失败");

    const longTarget = { type: "siteKey", siteId: "s1", keyId: "k1" };
    const longView = buildTaskbarView({
      settings: {
        activeTarget: longTarget,
        sites: [{ id: "s1", name: "Relay", keys: [{ id: "k1", name: "VeryLongApiKeyName" }] }],
      },
    });
    expect(formatMenubarTitle(longView)).toBe("VeryLongApi… · --");
  });
});

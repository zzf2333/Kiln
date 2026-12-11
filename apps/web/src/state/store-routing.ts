import type { MvpView, SettingsTab } from "./store";

export const VALID_VIEWS = new Set<MvpView>([
  "board",
  "lineup",
  "detail",
  "inbox",
  "intake",
  "resolve",
  "usage",
  "ledger",
  "settings",
]);

export const VALID_SETTINGS_TABS = new Set<SettingsTab>([
  "providers",
  "spaces",
  "limits",
  "pricing",
  "remote",
  "conn",
]);

export function parseLocationHash(): {
  view: MvpView;
  taskId: string | null;
  settingsTab: SettingsTab;
  hadInvalidRoute: boolean;
  pairToken: string | null;
} {
  if (typeof window === "undefined") {
    return {
      view: "board",
      taskId: null,
      settingsTab: "providers",
      hadInvalidRoute: false,
      pairToken: null,
    };
  }
  const raw = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  if (!raw) {
    const pathMatch = /^\/tasks\/([^/]+)$/.exec(window.location.pathname);
    if (pathMatch && pathMatch[1]) {
      try {
        return {
          view: "detail",
          taskId: decodeURIComponent(pathMatch[1]),
          settingsTab: "providers",
          hadInvalidRoute: false,
          pairToken: null,
        };
      } catch {
        // Ignore malformed URI encoding
      }
    }
    return {
      view: "board",
      taskId: null,
      settingsTab: "providers",
      hadInvalidRoute: false,
      pairToken: null,
    };
  }
  const params = new URLSearchParams(raw);
  const pairParam = params.get("pair")?.trim() ?? "";
  if (pairParam.length > 0) {
    return {
      view: "board",
      taskId: null,
      settingsTab: "providers",
      hadInvalidRoute: false,
      pairToken: pairParam,
    };
  }
  const rawTab = params.get("tab");
  const settingsTab: SettingsTab =
    rawTab && VALID_SETTINGS_TABS.has(rawTab as SettingsTab)
      ? (rawTab as SettingsTab)
      : "providers";

  const taskParam = params.get("task");
  if (taskParam) {
    return {
      view: "detail",
      taskId: taskParam,
      settingsTab,
      hadInvalidRoute: false,
      pairToken: null,
    };
  }
  const resolveParam = params.get("resolve");
  if (resolveParam) {
    return {
      view: "resolve",
      taskId: resolveParam,
      settingsTab,
      hadInvalidRoute: false,
      pairToken: null,
    };
  }
  const viewParam = params.get("view");
  if (viewParam) {
    if (
      viewParam === "workflow" ||
      viewParam === "roles" ||
      (viewParam === "settings" && rawTab === "roles")
    ) {
      return {
        view: "lineup",
        taskId: null,
        settingsTab: "providers",
        hadInvalidRoute: false,
        pairToken: null,
      };
    }
    if (
      viewParam !== "detail" &&
      viewParam !== "resolve" &&
      VALID_VIEWS.has(viewParam as MvpView)
    ) {
      return {
        view: viewParam as MvpView,
        taskId: null,
        settingsTab,
        hadInvalidRoute: false,
        pairToken: null,
      };
    }
    return {
      view: "board",
      taskId: null,
      settingsTab,
      hadInvalidRoute: true,
      pairToken: null,
    };
  }
  return {
    view: "board",
    taskId: null,
    settingsTab,
    hadInvalidRoute: false,
    pairToken: null,
  };
}

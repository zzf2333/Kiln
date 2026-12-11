import { Component, Suspense, lazy, useEffect, useMemo, type ReactNode } from "react";
import { CommandPalette } from "./components/CommandPalette";
import { IntakeDock } from "./components/IntakeDock";
import { Sidebar } from "./components/Sidebar";
import { SpaceModal } from "./components/SpaceModal";
import { Statusbar } from "./components/Statusbar";
import { Tabbar } from "./components/Tabbar";
import { useBackgroundAnimationPause } from "./lib/backgroundVisibility";
import { useDecisionNotifications } from "./lib/decisionNotifications";
import { KilnWebStore, StoreContext, useKilnStore } from "./state/store";
import { BoardView } from "./views/BoardView";
import { InboxView } from "./views/InboxView";
import { LedgerView } from "./views/LedgerView";
import { RemoteAuthView } from "./views/RemoteAuthView";
import { ResolveView } from "./views/ResolveView";
import { UsageView } from "./views/UsageView";

const DetailView = lazy(() =>
  import("./views/DetailView").then((m) => ({ default: m.DetailView })),
);
const IntakeView = lazy(() =>
  import("./views/IntakeView").then((m) => ({ default: m.IntakeView })),
);
const SettingsView = lazy(() =>
  import("./views/SettingsView").then((m) => ({ default: m.SettingsView })),
);
const WorkflowView = lazy(() =>
  import("./views/WorkflowView").then((m) => ({ default: m.WorkflowView })),
);

class ViewChunkErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  override state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return (
        <main className="main auth-loading" style={{ gap: "10px", flexDirection: "column" }}>
          <span>视图资源已更新或加载失败</span>
          <button
            type="button"
            className="btn btn-sm btn-light"
            onClick={() => window.location.reload()}
          >
            重新加载页面
          </button>
        </main>
      );
    }
    return this.props.children;
  }
}

function AppShell() {
  const { store, state } = useKilnStore();

  useBackgroundAnimationPause();

  useDecisionNotifications({
    pendingDecisions: state.pendingDecisions,
    tasks: state.tasks,
    bootstrapped: state.lastConnectedAt !== null,
    onOpenTask: (taskId) => store.openTask(taskId),
  });

  useEffect(() => {
    document.body.classList.toggle("nav-open", state.navOpen);
  }, [state.navOpen]);

  useEffect(() => {
    document.body.classList.toggle("side-hidden", state.sidebarCollapsed);
  }, [state.sidebarCollapsed]);

  useEffect(() => {
    document.body.classList.toggle(
      "in-converse",
      state.authChecked &&
        state.authAuthenticated &&
        (state.view === "intake" || state.view === "resolve"),
    );
  }, [state.authChecked, state.authAuthenticated, state.view]);

  useEffect(() => {
    let blurTimer: ReturnType<typeof setTimeout> | null = null;

    const onFocusIn = (e: FocusEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        if (blurTimer) {
          clearTimeout(blurTimer);
          blurTimer = null;
        }
        document.body.classList.add("kb-open");
      }
    };

    const onFocusOut = (): void => {
      blurTimer = setTimeout(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!active || (active.tagName !== "INPUT" && active.tagName !== "TEXTAREA")) {
          document.body.classList.remove("kb-open");
        }
      }, 80);
    };

    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);

    return () => {
      if (blurTimer) clearTimeout(blurTimer);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      document.body.classList.remove("nav-open", "side-hidden", "in-converse", "kb-open");
    };
  }, []);

  const renderView = () => {
    switch (state.view) {
      case "lineup":
        return <WorkflowView />;
      case "detail":
        return <DetailView />;
      case "inbox":
        return <InboxView />;
      case "intake":
        return <IntakeView />;
      case "resolve":
        return <ResolveView />;
      case "usage":
        return <UsageView />;
      case "ledger":
        return <LedgerView />;
      case "settings":
        return <SettingsView />;
      case "board":
      default:
        return <BoardView />;
    }
  };

  const renderToast = () => (
    <div
      className={`toast ${state.toastMessage ? "show" : ""}`}
      id="toast"
      role="status"
      aria-live="polite"
    >
      {state.toastMessage ?? ""}
    </div>
  );

  if (!state.authChecked) {
    return (
      <>
        <main className="auth-gate" aria-label="正在连接 Kiln">
          <div className="auth-loading">正在连接 Kiln…</div>
        </main>
        {renderToast()}
      </>
    );
  }

  if (state.authMode === "remote" && !state.authAuthenticated) {
    return (
      <>
        <RemoteAuthView />
        {renderToast()}
      </>
    );
  }

  return (
    <>
      <div className="app">
        <Sidebar />
        <ViewChunkErrorBoundary>
          <Suspense fallback={<main className="main auth-loading">加载视图中…</main>}>
            {renderView()}
          </Suspense>
        </ViewChunkErrorBoundary>
        <Statusbar />
      </div>
      <div className="nav-mask" onClick={() => store.setNavOpen(false)} />
      <Tabbar />
      <IntakeDock />
      <CommandPalette />
      <SpaceModal />
      {renderToast()}
    </>
  );
}

export function App() {
  const store = useMemo(() => new KilnWebStore(), []);

  useEffect(() => {
    return store.start();
  }, [store]);

  return (
    <StoreContext.Provider value={store}>
      <AppShell />
    </StoreContext.Provider>
  );
}

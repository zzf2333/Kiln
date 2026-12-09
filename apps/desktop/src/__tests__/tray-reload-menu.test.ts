import type { MenuItemConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const electronMocks = vi.hoisted(() => {
  const createdWindows: Array<{
    destroyed: boolean;
    reload: ReturnType<typeof vi.fn>;
    reloadIgnoringCache: ReturnType<typeof vi.fn>;
  }> = [];
  const trayMenuTemplates: MenuItemConstructorOptions[][] = [];
  const appMenuTemplates: MenuItemConstructorOptions[][] = [];

  class MockTray {
    setTitle = vi.fn();
    setToolTip = vi.fn();
    setContextMenu = vi.fn((menu: { template: MenuItemConstructorOptions[] }) => {
      trayMenuTemplates.push(menu.template);
    });
    destroy = vi.fn();
  }

  class MockBrowserWindow {
    static getAllWindows = vi.fn(() => []);
    destroyed = false;
    reload = vi.fn();
    reloadIgnoringCache = vi.fn();
    webContents = {
      getUserAgent: vi.fn(() => "Mozilla/5.0"),
      setUserAgent: vi.fn(),
      executeJavaScript: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      reload: this.reload,
      reloadIgnoringCache: this.reloadIgnoringCache,
    };

    constructor() {
      createdWindows.push(this);
    }

    isDestroyed = vi.fn(() => this.destroyed);
    isMinimized = vi.fn(() => false);
    restore = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    on = vi.fn();
    once = vi.fn();
    loadURL = vi.fn().mockResolvedValue(undefined);
    destroy = vi.fn(() => {
      this.destroyed = true;
    });
  }

  const nativeImage = {
    createEmpty: vi.fn(() => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
      isEmpty: vi.fn(() => true),
    })),
    createFromPath: vi.fn(() => ({
      isEmpty: vi.fn(() => true),
      setTemplateImage: vi.fn(),
    })),
  };

  const Menu = {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => ({ template })),
    setApplicationMenu: vi.fn((menu: { template: MenuItemConstructorOptions[] }) => {
      appMenuTemplates.push(menu.template);
    }),
  };

  const app = {
    dock: {
      setIcon: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
    },
  };

  return {
    BrowserWindow: MockBrowserWindow,
    Menu,
    Tray: MockTray,
    app,
    appMenuTemplates,
    createdWindows,
    nativeImage,
    nativeTheme: { shouldUseDarkColors: true },
    shell: { openExternal: vi.fn() },
    trayMenuTemplates,
  };
});

vi.mock("electron", () => ({
  BrowserWindow: electronMocks.BrowserWindow,
  Menu: electronMocks.Menu,
  Tray: electronMocks.Tray,
  app: electronMocks.app,
  nativeImage: electronMocks.nativeImage,
  nativeTheme: electronMocks.nativeTheme,
  shell: electronMocks.shell,
}));

import { validateKilndUrl } from "../model.js";
import {
  DesktopTrayController,
  buildMacApplicationMenuTemplate,
  type TrayCoordinator,
} from "../tray.js";
import { destroyMainWindow, openOrFocusMainWindow, reloadMainWindow } from "../window-manager.js";

function makeCoordinator() {
  const reloadWorkbenchSpy = vi.fn();
  const coordinator: TrayCoordinator = {
    triggerRefresh: vi.fn(),
    beginStartKilnd: vi.fn(() => true),
    finishStartKilnd: vi.fn(),
    requestShutdown: vi.fn(),
    openWorkbench: vi.fn(),
    reloadWorkbench: reloadWorkbenchSpy,
    quitApp: vi.fn().mockResolvedValue(undefined),
  };
  return { coordinator, reloadWorkbenchSpy };
}

afterEach(() => {
  destroyMainWindow();
  electronMocks.createdWindows.length = 0;
  electronMocks.trayMenuTemplates.length = 0;
  electronMocks.appMenuTemplates.length = 0;
  vi.clearAllMocks();
});

describe("desktop reload menu & window-manager reload", () => {
  it("registers native reload and forceReload items in buildMacApplicationMenuTemplate", () => {
    const kilndUrl = validateKilndUrl("http://127.0.0.1:4310");
    const { coordinator } = makeCoordinator();
    const template = buildMacApplicationMenuTemplate(kilndUrl, coordinator);

    const workbenchMenu = template.find((item) => item.label === "工作台");
    expect(workbenchMenu).toBeTruthy();
    const submenu = workbenchMenu!.submenu as MenuItemConstructorOptions[];
    expect(submenu.some((item) => item.role === "reload" && item.label === "刷新工作台")).toBe(
      true,
    );
    expect(
      submenu.some((item) => item.role === "forceReload" && item.label === "强制刷新（忽略缓存）"),
    ).toBe(true);
  });

  it("includes 刷新工作台页面 in tray menu and invokes coordinator.reloadWorkbench(true)", () => {
    const kilndUrl = validateKilndUrl("http://127.0.0.1:4310");
    const { coordinator, reloadWorkbenchSpy } = makeCoordinator();
    const tray = new DesktopTrayController(kilndUrl, coordinator);

    const latestTemplate = electronMocks.trayMenuTemplates.at(-1);
    expect(latestTemplate).toBeTruthy();
    const reloadItem = latestTemplate!.find((item) => item.label === "刷新工作台页面");
    expect(reloadItem).toBeTruthy();

    reloadItem!.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
    expect(reloadWorkbenchSpy).toHaveBeenCalledWith(true);

    tray.destroy();
  });

  it("reloads existing mainWindow (with and without cache) and returns false when closed", () => {
    expect(reloadMainWindow(false)).toBe(false);
    expect(reloadMainWindow(true)).toBe(false);

    const kilndUrl = validateKilndUrl("http://127.0.0.1:4310");
    openOrFocusMainWindow(kilndUrl, null);
    const win = electronMocks.createdWindows[0];
    expect(win).toBeTruthy();

    expect(reloadMainWindow(false)).toBe(true);
    expect(win!.reload).toHaveBeenCalledTimes(1);
    expect(win!.reloadIgnoringCache).not.toHaveBeenCalled();

    expect(reloadMainWindow(true)).toBe(true);
    expect(win!.reloadIgnoringCache).toHaveBeenCalledTimes(1);

    destroyMainWindow();
    expect(reloadMainWindow(false)).toBe(false);
  });
});

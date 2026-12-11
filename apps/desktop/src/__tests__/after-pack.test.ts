import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

describe("apps/desktop afterPack hook", () => {
  it("seals unsigned macOS .app bundles via ad-hoc codesign and skips signed or non-darwin builds", async () => {
    const afterPackPath = path.resolve(import.meta.dirname, "../../scripts/after-pack.mjs");
    const { default: afterPack } = (await import(pathToFileURL(afterPackPath).href)) as {
      default: (
        context: {
          electronPlatformName: string;
          appOutDir: string;
          packager?: { appInfo?: { productFilename?: string } };
        },
        options?: {
          hostPlatform?: NodeJS.Platform;
          env?: NodeJS.ProcessEnv;
          execCodesign?: (appPath: string) => Promise<void>;
        },
      ) => Promise<{ signedAdhoc: boolean; appPath?: string }>;
    };
    const signedCalls: string[] = [];
    const expectedAppPath = path.join("/tmp/kiln-release/mac-arm64", "Kiln.app");
    const unsignedRes = await afterPack(
      {
        electronPlatformName: "darwin",
        appOutDir: "/tmp/kiln-release/mac-arm64",
        packager: { appInfo: { productFilename: "Kiln" } },
      },
      {
        hostPlatform: "darwin",
        env: {},
        execCodesign: async (appPath: string) => {
          signedCalls.push(appPath);
        },
      },
    );
    expect(unsignedRes).toEqual({
      signedAdhoc: true,
      appPath: expectedAppPath,
    });
    expect(signedCalls).toEqual([expectedAppPath]);

    const devIdRes = await afterPack(
      {
        electronPlatformName: "darwin",
        appOutDir: "/tmp/kiln-release/mac-arm64",
        packager: { appInfo: { productFilename: "Kiln" } },
      },
      {
        hostPlatform: "darwin",
        env: { CSC_LINK: "base64-p12" },
        execCodesign: async (appPath: string) => {
          signedCalls.push(appPath);
        },
      },
    );
    expect(devIdRes).toEqual({ signedAdhoc: false });

    const winRes = await afterPack(
      {
        electronPlatformName: "win32",
        appOutDir: "/tmp/kiln-release/win-unpacked",
        packager: { appInfo: { productFilename: "Kiln" } },
      },
      {
        hostPlatform: "darwin",
        env: {},
        execCodesign: async (appPath: string) => {
          signedCalls.push(appPath);
        },
      },
    );
    expect(winRes).toEqual({ signedAdhoc: false });
    expect(signedCalls).toHaveLength(1);
  });
});

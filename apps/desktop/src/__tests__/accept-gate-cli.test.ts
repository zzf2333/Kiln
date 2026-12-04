import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const gateScriptUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../../../../scripts/accept-gate.mjs"),
).href;

describe("scripts/accept-gate.mjs safety & CLI guards", () => {
  it("parses --port, --skip-pack, and --keep-temp", async () => {
    const mod = (await import(gateScriptUrl)) as {
      parseAcceptGateArgs: (argv: string[]) => {
        port: number;
        skipPack: boolean;
        keepTemp: boolean;
      };
    };
    expect(mod.parseAcceptGateArgs([])).toEqual({
      port: 45810,
      skipPack: false,
      keepTemp: false,
    });
    expect(mod.parseAcceptGateArgs(["--port", "46100", "--skip-pack", "--keep-temp"])).toEqual({
      port: 46100,
      skipPack: true,
      keepTemp: true,
    });
  });

  it("refuses ~/.kiln or reserved dev/prod ports (4310/4311/5173)", async () => {
    const mod = (await import(gateScriptUrl)) as {
      assertIsolatedAcceptEnv: (opts: {
        localPort: number;
        remotePort: number;
        kilnHome: string;
      }) => void;
    };

    expect(() =>
      mod.assertIsolatedAcceptEnv({
        localPort: 4310,
        remotePort: 45811,
        kilnHome: "/tmp/kiln-ag-test",
      }),
    ).toThrow(/reserved/i);

    expect(() =>
      mod.assertIsolatedAcceptEnv({
        localPort: 45810,
        remotePort: 45811,
        kilnHome: path.join(os.homedir(), ".kiln"),
      }),
    ).toThrow(/\.kiln/i);

    expect(() =>
      mod.assertIsolatedAcceptEnv({
        localPort: 45810,
        remotePort: 45811,
        kilnHome: "/tmp/kiln-ag-safe",
      }),
    ).not.toThrow();
  });
});

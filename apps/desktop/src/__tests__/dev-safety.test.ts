import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const devScriptUrl = pathToFileURL(
  path.resolve(import.meta.dirname, "../../../../scripts/dev.mjs"),
).href;

describe("scripts/dev.mjs safety guard", () => {
  it("parses --allow-default-home flag", async () => {
    const devMod = (await import(devScriptUrl)) as {
      parseArgs: (argv: string[]) => { allowDefaultHome?: boolean; kilndPort: number };
    };
    const parsedDefault = devMod.parseArgs([]);
    expect(parsedDefault.allowDefaultHome).toBe(false);

    const parsedAllowed = devMod.parseArgs(["--allow-default-home"]);
    expect(parsedAllowed.allowDefaultHome).toBe(true);
  });

  it("blocks default port 4310 without KILN_HOME in non-TTY or AI agent environments", async () => {
    const devMod = (await import(devScriptUrl)) as {
      assertSafeDevInvocation?: (
        opts: { kilndPort: number; allowDefaultHome?: boolean },
        env: Record<string, string | undefined>,
        isTTY: boolean,
      ) => void;
    };

    expect(typeof devMod.assertSafeDevInvocation).toBe("function");

    expect(() =>
      devMod.assertSafeDevInvocation?.({ kilndPort: 4310, allowDefaultHome: false }, {}, false),
    ).toThrow(/KILN_HOME|--allow-default-home/i);

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: false },
        { ANTIGRAVITY_CLI: "1" },
        true,
      ),
    ).toThrow(/KILN_HOME|--allow-default-home/i);

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: false },
        { ANTIGRAVITY_AGENT: "1" },
        true,
      ),
    ).toThrow(/KILN_HOME|--allow-default-home/i);

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: false },
        { CLAUDECODE: "1" },
        true,
      ),
    ).toThrow(/KILN_HOME|--allow-default-home/i);

    expect(() =>
      devMod.assertSafeDevInvocation?.({ kilndPort: 45310, allowDefaultHome: false }, {}, false),
    ).toThrow(/KILN_HOME|--allow-default-home/i);

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 45310, allowDefaultHome: false },
        { ANTIGRAVITY_AGENT: "1" },
        true,
      ),
    ).toThrow(/KILN_HOME|--allow-default-home/i);
  });

  it("allows isolated KILN_HOME, explicit --allow-default-home, or interactive human TTY", async () => {
    const devMod = (await import(devScriptUrl)) as {
      assertSafeDevInvocation?: (
        opts: { kilndPort: number; allowDefaultHome?: boolean },
        env: Record<string, string | undefined>,
        isTTY: boolean,
      ) => void;
    };

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 44310, allowDefaultHome: false },
        { KILN_HOME: "/tmp/kiln-isolated", ANTIGRAVITY_CLI: "1" },
        false,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: false },
        { KILN_HOME: "/tmp/kiln-isolated", CODEX_SANDBOX: "1" },
        false,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: false },
        { ANTIGRAVITY_AGENT: "0", CI: "false" },
        true,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 44310, allowDefaultHome: false },
        { KILN_HOME: "/tmp/kiln-isolated", ANTIGRAVITY_AGENT: "1" },
        true,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: true },
        { ANTIGRAVITY_CLI: "1" },
        false,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.(
        { kilndPort: 4310, allowDefaultHome: true },
        { ANTIGRAVITY_AGENT: "1" },
        true,
      ),
    ).not.toThrow();

    expect(() =>
      devMod.assertSafeDevInvocation?.({ kilndPort: 4310, allowDefaultHome: false }, {}, true),
    ).not.toThrow();
  });
});

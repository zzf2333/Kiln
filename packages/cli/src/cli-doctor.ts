import { KilnStore, probeCliBinary } from "@kiln/kernel";
import type { CliDispatchDeps, DispatchCheckResult } from "./cli-dispatch.js";

const API_TIMEOUT_MS = 5_000;

export async function checkDoctorProviders(
  fetchImpl: typeof fetch,
  baseUrl: string,
  kilndOnline: boolean,
  kilnHome: string,
  fetchWithTimeoutFn: CliDispatchDeps["fetchWithTimeout"],
): Promise<DispatchCheckResult> {
  if (kilndOnline) {
    try {
      const res = await fetchWithTimeoutFn(
        fetchImpl,
        `${baseUrl}/api/providers`,
        { method: "GET" },
        API_TIMEOUT_MS,
      );
      if (res.ok) {
        const body = (await res.json()) as {
          providers?: Array<{ provider_id?: string; status?: string }>;
        };
        const list = Array.isArray(body.providers) ? body.providers : [];
        const ready = list
          .filter((p) => p.status === "ready" || p.status === "cooldown")
          .map((p) => p.provider_id)
          .filter((id): id is string => Boolean(id));
        const unavail = list
          .filter((p) => p.status !== "ready" && p.status !== "cooldown")
          .map((p) => p.provider_id)
          .filter((id): id is string => Boolean(id));
        return {
          id: "providers",
          ok: ready.length > 0,
          required: false,
          status: ready.length > 0 ? "pass" : "warn",
          detail:
            ready.length > 0
              ? `Ready: ${ready.join(", ")}${unavail.length > 0 ? ` | Unavailable: ${unavail.join(", ")}` : ""}`
              : `No ready CLI/ACP providers configured${unavail.length > 0 ? ` (unavailable: ${unavail.join(", ")})` : ""}`,
          meta: { providers: list },
        };
      }
    } catch {
      // Fallback to local binary probe below when /api/providers is unavailable
    }
  }

  let enabledEntries: Array<{
    id: string;
    adapter: string;
    command?: string;
    env: Record<string, string>;
  }> = [];
  const tempStore = new KilnStore({ kilnHome });
  try {
    enabledEntries = tempStore.readEffectiveProvidersConfig().providers.filter((p) => p.enabled);
  } finally {
    tempStore.close();
  }

  const ready: string[] = [];
  const missing: string[] = [];
  await Promise.all(
    enabledEntries.map(async (entry) => {
      const cmd = entry.command?.trim() || entry.id;
      const probe = await probeCliBinary(cmd, {
        env: { ...process.env, ...entry.env },
      });
      if (probe.available) {
        ready.push(probe.version ? `${entry.id}(${probe.version})` : entry.id);
      } else {
        missing.push(entry.id);
      }
    }),
  );

  return {
    id: "providers",
    ok: ready.length > 0,
    required: false,
    status: ready.length > 0 ? "pass" : "warn",
    detail:
      ready.length > 0
        ? `Available CLIs: ${ready.sort().join(", ")}${missing.length > 0 ? ` | Missing: ${missing.sort().join(", ")}` : ""}`
        : `No supported Agent CLI binaries detected on PATH (${missing.sort().join(", ")})`,
    meta: { ready: ready.sort(), missing: missing.sort() },
  };
}

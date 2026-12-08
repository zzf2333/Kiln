# Kiln Efficiency Benchmark (`evals/efficiency-bench`)

Three-tier SHA256-frozen black-box benchmark harness on `ink-hud` (`a6950f94e2a37627079666916f017dc62fcc0548`) for measuring single-variable Kiln efficiency improvements across Round 0..8.

## 1. Benchmark Tiers

| Tier   | Task ID          | Preset          | Target Pattern                                                                                                                                                                            | Scope                                                                                                                                                                                |
| ------ | ---------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **S1** | `s1-narrow`      | `standard_dev`  | Narrow slice fast convergence (`implement -> verify -> review -> deliver`), target 1 round, 0 compactions                                                                                 | `src/detect/**`, `src/core/braille.ts`, `src/render/capabilities.ts`, `test/detect/**`, `test/render/**`                                                                             |
| **S2** | `s2-rework`      | `standard_dev`  | Runtime pitfall hot rework with pre-registered frozen probe (`accept_probes/manifest.yaml` + `s2-repro-pitfall.mjs`), exercising `#seq` board + `kiln probe-check --fast` + `warm_rework` | `src/render/image/**`, `src/render/charEncoders.ts`, `src/core/block.ts`, `src/index.ts`, `test/render/**`                                                                           |
| **S3** | `s3-cross-layer` | `full_delivery` | Cross-layer coupled multi-slice task (`plan -> loop[implement, verify, accept, review] -> deliver`), `>15` files, `>=2` layers, child subtask tree aggregation via `tree_summary`         | `src/detect/**`, `src/core/**`, `src/render/**`, `src/components/common/**`, `src/components/PieChart.tsx`, `src/components/LineChart.tsx`, `src/index.ts`, `examples/**`, `test/**` |

## 2. Fixed Providers, Roster & Workflows

Every run pins identical config in an isolated scratch `KILN_HOME`:

- **Providers (`config/providers.yaml`)**:
  - `pi`: `adapter: pi_rpc`, `command: pi`, `args: ["--mode", "rpc"]`, `enabled: true`
  - `agy`: `adapter: acp`, `command: agy`, `args: ["acp", "--stdio", "--disable-telemetry"]`, `enabled: true`
  - `codex`, `claude`, `gemini`, `opencode`: `enabled: false`
- **Roster (`config/roster.yaml`) & Workflows (`config/workflows.yaml`)**:
  - `main_dev` (`implement`): `pi` / `group/work`, `effort: high`, `allow_full_access_fallback: false`
  - `fast_fix`: `enabled: false`, `escalation_target: main_dev`
  - `advisor` (inherited by `plan`): `agy` / `gemini-4-carbon-high`, `effort: high`
  - `reviewer` (`review`): `agy` / `claude-opus-5-5-medium`, `effort: medium`
  - `verifier` (`accept`): `agy` / `gemini-pro-orchestrator-neon`, `effort: high`, `verifier_capabilities: ["cli"]`
  - `tester` (`verify`), `deliverer` (`deliver`): `mode: kernel`
  - `default_template_id: standard_dev`, `heterogeneous_review: false`, `default_autonomy: cruise`

## 3. Composite Net Efficiency Formula

For each tier $k \in \{1..N\}$ compared against Round 0 baseline ($T_{k,0} = \text{active\_wall\_ms}$, $R_{k,0} = \text{raw\_tokens}$):

$$\text{Gain}_k = 1 - \sqrt{\frac{T_{k,r}}{T_{k,0}} \times \frac{R_{k,r}}{R_{k,0}}}$$

Across $N$ evaluated tiers:

$$\text{CompositeGain}_{\text{vs }R_0} = 1 - \left(\prod_{k=1}^{N} \frac{T_{k,r}}{T_{k,0}} \cdot \frac{R_{k,r}}{R_{k,0}}\right)^{\frac{1}{2N}}$$

$$\text{NetGain}_{\text{vs best}} = 1 - \left(\prod_{k=1}^{N} \frac{T_{k,r}}{T_{k,best}} \cdot \frac{R_{k,r}}{R_{k,best}}\right)^{\frac{1}{2N}}$$

## 4. Keep / Discard & Stopping Rules

- **Hard Quality Gate (required to KEEP)**:
  1. `pass_rate === 1.0` (`100%` of evaluated tiers reach `done` and pass frozen probes).
  2. `shasum -a 256 -c SHA256SUMS` passes both before and after execution.
  3. `pnpm check && pnpm typecheck` pass on the Kiln worktree.
  4. Independent `reviewer` verdict is `pass` (`P0 === 0 && P1 === 0`).
  5. No regression in `compaction_count` when baseline/current-best is `0` on `S1`/`S2`, and no increase in diagnostic root-cause failure tags.
- **Screening vs Full Confirmation**:
  - Single-tier runs may screen a hypothesis ONLY if `NetGain_vs_best >= +5%`, and MUST be confirmed on full `S1+S2+S3` before keeping.
  - A round is **KEPT** iff all Hard Quality Gates pass and `CompositeGain_vs_R0 > best_CompositeGain_vs_R0`.
  - Otherwise **DISCARD** via safe rollback (`git reset --hard <last_kept_sha>`, `git clean -fd -- packages apps`, restore `experiments/`, `pnpm build`).
- **Stopping Rule**:
  - Stop immediately when `round === 8`, elapsed wall clock $\ge 12\text{h}$, or **2 consecutive completed rounds** achieve `NetGain_vs_best < 15%`.

## 5. Usage

```bash
# Preflight environment, checksums, and baseline probe failure verification
node evals/efficiency-bench/run-bench.mjs \
  --preflight-only \
  --scratch-dir /tmp/kiln-bench-runs \
  --label preflight

# Full 3-tier benchmark run
node evals/efficiency-bench/run-bench.mjs \
  --tiers S1,S2,S3 \
  --scratch-dir /tmp/kiln-bench-runs \
  --label round-0
```

# Kiln Efficiency Climb — Experiment Summary (`experiments/SUMMARY.md`)

**Branch**: `feat/kiln-efficiency-climb`  
**Benchmark**: `evals/efficiency-bench` (`ink-hud` `a6950f94e2a37627079666916f017dc62fcc0548`)  
**Models (Pinned)**: `main_dev = pi/group/work (high)`, `advisor/plan = agy/gemini-4-carbon-high`, `reviewer = agy/claude-opus-5-5-medium`, `verifier = agy/gemini-pro-orchestrator-neon`  
**Hillclimb Status**: **STOPPED at Round 2** per SPEC §4.4 Stopping Rule #3 (**2 consecutive completed rounds** — Round 1 `-15.74%`, Round 2 `discarded` / Gate #1 fail — achieved `< 15%` retained net improvement). Active product code restored cleanly to Stage 0 (`0bd1b11`).

## 1. Round-by-Round Comparison Table

| Round       | Scope      | Lever / Hypothesis                     | Status      |        Pass Rate |   Active Wall |     Raw Tokens | Effective Tokens |   Turns | Compactions | Bash Ratio |  Rework Wasted |     Cost USD | Net Gain vs R0 | Reviewer                 |
| ----------- | ---------- | -------------------------------------- | ----------- | ---------------: | ------------: | -------------: | ---------------: | ------: | ----------: | ---------: | -------------: | -----------: | -------------: | ------------------------ |
| **0 (S1)**  | `S1`       | Baseline (`standard_dev`)              | `baseline`  |     100.0% (4/4) |       596.3 s |      6,090,952 |          212,546 |      72 |           0 |      71.9% |      3,534,213 |      $0.7841 |          0.00% | pass (P0:0,P1:0,P2:0)    |
| **0 (S2)**  | `S2`       | Baseline (`standard_dev`)              | `baseline`  |     100.0% (4/4) |     1,154.3 s |      9,957,286 |          443,035 |     102 |           1 |      61.9% |      7,868,714 |      $1.4933 |          0.00% | pass (P0:0,P1:0,P2:0)    |
| **0 (S3)**  | `S3`       | Baseline (`full_delivery`)             | `baseline`  |     100.0% (4/4) |     2,937.2 s |     28,243,642 |        1,549,494 |     241 |           1 |      47.4% |              0 |      $7.7971 |          0.00% | pass (P0:0,P1:0,P2:0)    |
| **0 (All)** | `S1+S2+S3` | **Stage 0 Baseline Total**             | `baseline`  | **100.0% (3/3)** | **4,687.8 s** | **44,291,880** |    **2,205,075** | **415** |       **2** |  **53.6%** | **11,402,927** | **$10.0746** |      **0.00%** | pass (P0:0,P1:0,P2:0)    |
| **1 (S1)**  | `S1`       | `lever1_pi_bash_context` (`0020e31`)   | `discarded` |     100.0% (4/4) |       537.8 s |      5,891,705 |          205,073 |      72 |           0 |      68.8% |              0 |      $0.6043 |         +6.60% | not reviewed (discarded) |
| **1 (S2)**  | `S2`       | `lever1_pi_bash_context` (`0020e31`)   | `discarded` |     100.0% (4/4) |     1,947.5 s |     14,227,405 |          661,932 |     131 |           0 |      45.9% |     13,156,498 |      $3.6771 |        -55.26% | not reviewed (discarded) |
| **1 (S3)**  | `S3`       | `lever1_pi_bash_context` (`0020e31`)   | `discarded` |     100.0% (4/4) |     3,406.3 s |     27,836,533 |        1,748,733 |     272 |           0 |      45.0% |      7,966,278 |      $8.5302 |         -6.91% | not reviewed (discarded) |
| **1 (All)** | `S1+S2+S3` | **Round 1 Total (reverted `06d64ca`)** | `discarded` | **100.0% (3/3)** | **5,891.6 s** | **47,955,643** |    **2,615,738** | **475** |       **0** |  **48.0%** | **21,122,776** | **$12.8117** |    **-15.74%** | not reviewed (discarded) |
| **2 (S1)**  | `S1`       | `lever1_pi_bash_context` (`539999a`)   | `discarded` |     100.0% (4/4) |       234.2 s |      1,568,462 |          144,587 |      28 |           0 |      45.8% |              0 |      $0.5096 |        +68.20% | not reviewed (discarded) |
| **2 (S2)**  | `S2`       | `lever1_pi_bash_context` (`539999a`)   | `discarded` | 0.0% (`waiting`) |     1,442.1 s |      8,088,715 |          560,781 |      67 |           1 |      50.4% |      6,052,789 |      $2.9979 |         -0.74% | not reviewed (discarded) |
| **2 (S3)**  | `S3`       | `lever1_pi_bash_context` (`539999a`)   | `discarded` |     100.0% (4/4) |     1,926.5 s |     13,580,233 |        1,248,023 |     115 |           0 |      41.9% |              0 |      $6.8537 |        +43.84% | not reviewed (discarded) |
| **2 (All)** | `S1+S2+S3` | **Round 2 Total (reverted `0bd1b11`)** | `discarded` |  **66.7% (2/3)** | **3,602.8 s** | **23,237,410** |    **1,953,391** | **210** |       **1** |  **44.5%** |  **6,052,789** | **$10.3612** |   **+43.55%*** | not reviewed (discarded) |

> *Note: Round 2's raw `+43.55%` composite gain is invalidated by Hard Quality Gate #1 (`pass_rate = 66.7% < 100%` due to `S2` entering `waiting(advise#1)`), so effective retained gain is `<= 0%` (`discarded`).

### Round 0 Bottleneck Observations

1. **High `bash` + whole-file `cat` dump volume**: Across `S1+S2+S3`, workers executed `360 / 672` (`53.6%`) `bash` tool calls including **`160` whole-file `bash cat-dumps`** (`S1`: 21, `S2`: 40, `S3`: 99), driving `S2` round 3 (`005-implement`) to `150.8K` compaction and `S3` child `t-f04a5b4d` (`S3-3`) to `149.6K` compaction (`11.77M` raw tokens).
2. **`S2` review-rework loop**: `S2` passed `accept_cmd` and `s2-repro-pitfall.mjs` (`probes_ok: true`) in Round 1, then entered 2 warm rework rounds (`003-implement`, `005-implement`) due to `reviewer` rejections on `BlockRenderer` transparent-hole semantics and `charEncoders.ts` color blending (`79.0%` rework wasted tokens, `hot_rework_hit_rate: 100.0% (2/2)`).
3. **`S3` plan + child orchestration**: `S3` split cleanly in `plan#1` (`13m29s`, `$3.0678`) into 3 serial/wave children (`t-44e1e49a`, `t-a380eb33`, `t-f04a5b4d`), reached `done`, and passed `s3-verify.mjs` `4/4` (verified after updating `s3-verify.mjs:100` to accept RLE-merged `"  "` transparent row segments before Stage 0 freeze).
4. **Parent `S3` `accept` + `review` cost**: In `full_delivery`, `001-plan` (`$3.0678`), `003-accept` (`$2.0370`), and `004-review` (`$0.8812`) accounted for `$5.9860` (`76.8%` of `S3` cost) and `22m51s` of wall time on top of child execution (`26m07s`).

### Round 1 Discard Root-Cause Analysis (`lever1_pi_bash_context`, `0020e31` -> reverted `06d64ca`)

- **Targeted mechanism validated**: `truncateBashToolOutput` + native Pi compaction telemetry + bash `cat`-dump discipline reduced `compaction_count` from **`2 -> 0`** across all 3 tiers (`S1`: 0, `S2`: 0, `S3`: 0), cut aggregate `bash_ratio` from `53.6% -> 48.0%` (`S2`: `61.9% -> 45.9%`), and improved `S1` cleanly (`+6.60%`, 1-shot `implement -> review -> deliver`, `0` rework wasted tokens).
- **Why overall `CompositeGain_vs_R0` regressed (`-15.74%`)**:
  1. **`S2` (`-55.26%`)**: `001-implement` failed `s2-repro-pitfall.mjs` (`rgba-png-validation-and-crc`), warm-reworked in `002-implement`, then `003-review` rejected `BlockRenderer` / `charEncoders.ts`, causing `004-implement` to escalate to `005-advise` (`agy/gemini-4-carbon-high`, **`+760s` / `+$2.49`** including the advisor call & post-advise cold implement).
  2. **`S3` (`-6.91%`)**: Although `compactions` dropped `1 -> 0` and raw tokens edged down (`28.24M -> 27.84M`), 2 of 3 child subtasks (`t-a5460989`, `t-8cc6a471`) required a 2nd implement round (`rework_wasted_tokens = 7.97M` vs `0` in R0), raising wall time `2,937.2s -> 3,406.3s`.
- **Verdict**: Discarded per SPEC §4.4 (`CompositeGain_vs_R0 = -15.74% <= 0%`); consecutive `< 15%` counter = `1/2`.

### Round 2 Mechanistic Analysis & Stopping Rule Notice (`lever1_pi_bash_context`, `539999a` -> reverted `0bd1b11`)

- **Verified Breakthrough on `S1` (`+68.20%`) and `S3` (`+43.84%`)**: Adding Pi headless isolation flags (`--no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp --no-context-files`) in `pi-rpc-args.ts` stripped ~70K+ Turn-1 prompt/skill/extension bloat from `pi` workers:
  - **`S1`**: Wall time dropped `596.3s -> 234.2s` (**`-60.7%`**), raw tokens `6.09M -> 1.57M` (**`-74.2%`**), turns `72 -> 28`, `bash_ratio` `71.9% -> 45.8%`, `0` rework.
  - **`S3`**: Wall time dropped `2,937.2s -> 1,926.5s` (**`-34.4%`**), raw tokens `28.24M -> 13.58M` (**`-51.9%`**), turns `241 -> 115`, `compactions` `1 -> 0`, and all 3 child subtasks (`t-52f98e11`, `t-c2707d90`, `t-d77281e5`) completed in 1 round with `0` rework.
- **`S2` Failure Mode (`waiting(advise#1)`)**: `001-implement` and `003-implement` passed `accept_cmd` and `s2-repro-pitfall.mjs` (`probes_ok: true`), but `reviewer` (`claude-opus-5-5-medium`) rejected `BlockRenderer` in `002-review` and `004-review`, flagging the inherent contradiction in `tasks/S2.json` between preserving frozen `BLOCK_LUT` inverted glyphs (because `test/core/block.test.ts` and `test/components/PieChart.test.tsx` sit outside `S2`'s `scope`) and removing hardcoded `'black'` foreground holes. In `006-advise`, `advisor` escalated `advisor_need_decision`, putting `s2-rework` into `waiting`.
- **Stopping Rule Triggered**: Round 1 (`-15.74%`) and Round 2 (`discarded`, Hard Quality Gate #1 fail `pass_rate = 66.7% < 100%`) represent **2 consecutive completed rounds without `>= 15%` retained net improvement**. Per SPEC §4.4 Stopping Rule #3, the hillclimb stops at Round 2 with product code cleanly restored to Stage 0 (`0bd1b11`).

---

## 2. `kiln diagnose` Sample Outputs

### 2.1 Historical Fixture `t-105` (`/private/tmp/kiln-qa/v011-user-accept/kiln-home`)

```text
Kiln Diagnose: t-105 — 以现代终端为标杆重构 ink-hud 视觉渲染引擎与 HUD 设计系统
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Task Summary:
  Runs: 23 | Turns: 1878 | Active Wall: 5h8m (LLM: 4h30m [87.7%], Tool: 37m52s [12.3%]) | Task Span: 5h38m
  Tools: 2481 (1.32/turn) | Bash: 1830 (73.8%) | Bash cat-dumps: 1079
  Compactions: 17 | Peak Context: 5.67M (71.4%)
  Tokens (Total): raw=214.92M (214921911) | effective=11.49M | in=213.40M (cached=203.43M, uncached=9.97M) | cache_write=0 | out=1.52M | cost=$43.5787
    Runs: raw=212.58M ($42.3718) | Chat Overhead: raw=2.34M ($1.2069)
  Hot Rework Hit Rate: 10.0% (1/10) | Net Code Survival: 100.0% (9381/9381, git_diff)
  Rework Wasted: 194.92M raw (90.7%, $28.8502) | Failed Run Tokens: 150.54M
  Root-Cause Tags: 回执格式错=2, 门禁失忆=3, 探针未明=2, 超时挂死=1
```

### 2.2 Round 0 `S1` (`s1-narrow`)

```text
Kiln Diagnose: s1-narrow — S1: UTF-8 Braille capability defaults, protocol routing, and diagnostics
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Task Summary:
  Runs: 4 | Turns: 72 | Active Wall: 9m56s (LLM: 8m16s [83.1%], Tool: 1m41s [16.9%]) | Task Span: 10m12s
  Tools: 89 (1.24/turn) | Bash: 64 (71.9%) | Bash cat-dumps: 21
  Compactions: 0 | Peak Context: 480.5K (54.7%)
  Tokens (Total): raw=6.09M (6090952) | effective=212.5K | in=6.03M (cached=5.88M, uncached=152.0K) | cache_write=0 | out=60.5K | cost=$0.7841
  Hot Rework Hit Rate: 100.0% (1/1) | Net Code Survival: 100.0% (797/797, git_diff)
  Rework Wasted: 3.53M raw (58.0%, $0.5800) | Failed Run Tokens: 487.7K
  Root-Cause Tags: 回执格式错=0, 门禁失忆=0, 探针未明=0, 超时挂死=0
```

### 2.3 Round 0 `S2` (`s2-rework`)

```text
Kiln Diagnose: s2-rework — S2: RGBA raster canvas, 32-bit PNG, character encoders, and BlockRenderer compat
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Task Summary:
  Runs: 6 | Turns: 102 | Active Wall: 19m14s (LLM: 17m17s [89.8%], Tool: 1m58s [10.2%]) | Task Span: 19m43s
  Tools: 134 (1.31/turn) | Bash: 83 (61.9%) | Bash cat-dumps: 40
  Compactions: 1 | Peak Context: 497.4K (74.8%)
  Tokens (Total): raw=9.96M (9957286) | effective=443.0K | in=9.82M (cached=9.51M, uncached=304.9K) | cache_write=0 | out=138.2K | cost=$1.4933
  Hot Rework Hit Rate: 100.0% (2/2) | Net Code Survival: 100.0% (1428/1428, git_diff)
  Rework Wasted: 7.87M raw (79.0%, $1.0514) | Failed Run Tokens: 996.5K
  Root-Cause Tags: 回执格式错=0, 门禁失忆=0, 探针未明=0, 超时挂死=0
```

### 2.4 Round 0 `S3` (`s3-cross-layer`)

```text
Kiln Diagnose: s3-cross-layer — S3: Cross-layer capability, RGBA raster, dual-mode chart & examples upgrade
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Tree Summary (Parent + Children):
  Runs: 10 | Turns: 241 | Active Wall: 48m57s (LLM: 45m13s [92.4%], Tool: 3m44s [7.6%]) | Task Span: 49m30s
  Tools: 449 (1.86/turn) | Bash: 213 (47.4%) | Bash cat-dumps: 99
  Compactions: 1 | Peak Context: 3.42M (56.5%)
  Tokens (Total): raw=28.24M (28243642) | effective=1.55M | in=27.95M (cached=26.69M, uncached=1.26M) | cache_write=0 | out=290.7K | cost=$7.7971
  Hot Rework Hit Rate: N/A (0 rework runs) | Net Code Survival: 100.0% (2719/2719, git_diff)
  Rework Wasted: 0 raw (0.0%, $0.0000) | Failed Run Tokens: 0
  Root-Cause Tags: 回执格式错=0, 门禁失忆=0, 探针未明=0, 超时挂死=0

Child Subtasks (3):
- t-44e1e49a [done] (2 runs, wall=5m48s, raw=3.42M, cost=$0.5071) — S3-1: 终端能力检测、Braille 默认策略、图像协议路由与 TerminalDiagnostics
- t-a380eb33 [done] (2 runs, wall=7m20s, raw=5.08M, cost=$0.5600) — S3-2: RGBA 画布与 32-bit PNG 编码、RGBA 字符编码器与 BlockRenderer 顶重着色修复
- t-f04a5b4d [done] (2 runs, wall=12m59s, raw=12.27M, cost=$0.7439) — S3-3: 双模透明图像后端、LineChart transparent、PieChart title 与示例收口
```

### 2.5 Round 2 `S1` (`s1-narrow`, `539999a`)

```text
Kiln Diagnose: s1-narrow — S1: UTF-8 Braille capability defaults, protocol routing, and diagnostics
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Task Summary:
  Runs: 2 | Turns: 28 | Active Wall: 3m54s (LLM: 3m37s [92.6%], Tool: 17.4s [7.4%]) | Task Span: 4m4s
  Tools: 48 (1.71/turn) | Bash: 22 (45.8%) | Bash cat-dumps: 10
  Compactions: 0 | Peak Context: 412.0K (32.4%)
  Tokens (Total): raw=1.57M (1568462) | effective=144.6K | in=1.54M (cached=1.42M, uncached=113.0K) | cache_write=0 | out=31.6K | cost=$0.5096
  Hot Rework Hit Rate: N/A (0 rework runs) | Net Code Survival: 100.0% (643/643, git_diff)
  Rework Wasted: 0 raw (0.0%, $0.0000) | Failed Run Tokens: 0
  Root-Cause Tags: 回执格式错=0, 门禁失忆=0, 探针未明=0, 超时挂死=0
```

### 2.6 Round 2 `S3` (`s3-cross-layer`, `539999a`)

```text
Kiln Diagnose: s3-cross-layer — S3: Cross-layer capability, RGBA raster, dual-mode chart & examples upgrade
Space: ink-hud | Track: L2 | Status: done | Contract: v1

Tree Summary (Parent + Children):
  Runs: 10 | Turns: 115 | Active Wall: 32m7s (LLM: 31m6s [96.9%], Tool: 1m0s [3.1%]) | Task Span: 32m40s
  Tools: 320 (2.78/turn) | Bash: 134 (41.9%) | Bash cat-dumps: 62
  Compactions: 0 | Peak Context: 2.77M (50.8%)
  Tokens (Total): raw=13.58M (13580233) | effective=1.25M | in=13.37M (cached=12.33M, uncached=1.04M) | cache_write=0 | out=208.4K | cost=$6.8537
  Hot Rework Hit Rate: N/A (0 rework runs) | Net Code Survival: 100.0% (2147/2147, git_diff)
  Rework Wasted: 0 raw (0.0%, $0.0000) | Failed Run Tokens: 0
  Root-Cause Tags: 回执格式错=0, 门禁失忆=0, 探针未明=0, 超时挂死=0

Child Subtasks (3):
- t-52f98e11 [done] (2 runs, wall=4m27s, raw=1.86M, cost=$0.4233) — S3-2: Core BlockRenderer fix, RgbaCanvas, RGBA PNG & character encoders
- t-c2707d90 [done] (2 runs, wall=3m47s, raw=1.57M, cost=$0.5162) — S3-1: Detection, Braille defaults, image protocol overrides & diagnostics
- t-d77281e5 [done] (2 runs, wall=5m6s, raw=3.75M, cost=$0.4627) — S3-3: Transparent dual-mode chart backend, LineChart/PieChart props & examples
```

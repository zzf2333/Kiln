---
name: kiln-orchestrate
description: Delegate coding tasks or multi-slice dependency DAGs from an external AI CLI (Claude Code, Codex, agy, Pi) into local Kiln daemon isolation (`kilnd`), monitor completion/decisions, and keep main working tree clean.
---

# `kiln-orchestrate` — 外部主控终端反向编排 Kiln

当你（用户或外部主控 Agent CLI，例如 Claude Code / Codex / `agy` / Pi）需要把具体实现、多切片并行隔离开发或无人值守交付交给本地 `kilnd` 编排内核执行时，使用本技能规范的 CLI 入口。

## 核心工作流

1. **一句话极速直发单个任务 (`kiln run`)**

   ```bash
   kiln run "<具体任务指令>" [--space <spaceId>] [--preset quick|standard_dev|full_delivery] [--autonomy copilot|cruise|overnight] [--json]
   ```
   - 自动经 `POST /api/tasks/express` 建卡并立即唤醒调度器，纳入隔离 `git_worktree` / `scratch_dir`、`scope` 范围门禁与串行合并队列。
   - 若返回缺默认空间或缺失 `accept_cmd`，补充 `--space` / `--accept-cmd` 或改走 `kiln draft`。

2. **批量拓扑派单 (`kiln dispatch --json`)**

   ```bash
   cat <<'EOF' | kiln dispatch --space <spaceId> --autonomy cruise --json
   {
     "tasks": [
       { "key": "api", "prompt": "实现分页查询接口", "scope": ["packages/api/**"] },
       { "key": "ui", "prompt": "接入分页组件", "depends_on": ["api"], "scope": ["apps/web/**"] }
     ]
   }
   EOF
   ```
   - `depends_on` 支持引用同批符号 `key` 或既有 `t-*` 任务 ID；后端自动做 DAG 环检测并按拓扑序原子建卡（任一失败全批回滚）。

3. **阻塞等待执行与真实验收结果 (`kiln watch`)**
   ```bash
   kiln watch <taskId...> --json
   ```
   - 全部进入 `done`：返回退出码 **`0`**，输出交付引用 `delivered_ref` 与 B9 真实验收有效截图路径 `evidence_paths`。
   - 任一任务挂起 `waiting`（需人工/主控拍板）：返回退出码 **`2`**，输出 `decision.id`、问题与候选 `option.id`。按建议或人工决定通过 `kiln decide <taskId> --option <optionId>` 拍板后再次执行 `kiln watch`。
   - 任务取消或超时：返回退出码 **`1`**。

## 机制保证与不保证

- **保证**：通过 CLI 派发的任务与 Web UI 创建的任务共享同一 `kilnd` 确定性状态机、单事务租约、Worktree 隔离、范围门禁、USD 硬熔断与 B9 真实验收流程，在浏览器看板与桌面端实时可见；内部 Worker 会话仍严格锁定在只读权限降级与 7 工具 `kiln-mcp` 白名单内。
- **不保证**：`quick` 预设默认跳过前置调研与设计阶段；如跨多模块且规则未收敛，应先用 `standard_dev` / `full_delivery` 或 Web 立项讨论确认契约后再派单。

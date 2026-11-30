---
name: verify-kiln
description: "从真实用户入口（隔离 kilnd 守护进程、kiln CLI、生产态 Web 工作台、双端口远程配对与 Electron 桌面壳）端到端验证 Kiln 的行为与安全边界。当修改 Kiln 前后端/CLI/守护进程后需要真实入口验收、回归巡检或确认交付可用性时使用。局部纯函数单测和纯类型检查不用。"
metadata:
  version: "0.1.0"
  invocation: "model-or-user"
---

# Kiln 真实入口验证驱动规程（`verify-kiln`）

Kiln 是“一核多端”（`kilnd` 守护进程 + `kiln`/`kl` CLI + 生产态 Web 工作台 + Electron 桌面壳 + `kiln-mcp`）的本地优先编排系统。**单元测试（`pnpm test`）与类型检查（`pnpm typecheck`）不能替代真实入口验收。**

## 1. 绝对安全红线（执行前必读）

1. **严禁直接运行裸 `pnpm dev` / `pnpm dev:web` / `pnpm dev:desktop`**：
   `scripts/dev.mjs` 在未显式传入隔离 `KILN_HOME` 与 `--kilnd-url` 时默认指向用户真实的 `~/.kiln`（`:4310`），**会主动 `SIGTERM` 杀掉用户正在运行的个人 `kilnd` 守护进程**！
2. **严禁使用默认端口 `4310` / `4311` 或真实 `~/.kiln`**：
   所有验收一律使用 `mktemp -d /tmp/kiln-verify.XXXXXX` 创建的临时 `KILN_HOME` 与高段隔离端口（如 `4399` / 远程 `4398`）。
3. **默认锁死零付费 Token（预置空 `providers.yaml`）**：
   若不预先创建 `config/providers.yaml`，`kiln up` 首启会自动探测并启用本机已装的 `codex` / `pi` / `claude` / `agy` CLI；一旦触发 `drafts/:id/chat`、`recon`、`commit`、`resume`、`decide` 或默认 `retro`，就会消耗真实订阅额度。**除非用户明确授权实测真实模型调用**，启动前必须写入 `providers: []`（如需测编排状态流转，使用指向本地脚本的 `acp` mock provider）。
4. **严禁无隔离执行宿主机副作用操作**：
   未经用户明确授权，禁止运行 `kiln service install/uninstall`（改写 `~/Library/LaunchAgents`）、`POST /api/tasks/:id/deliver/git`（对真实远端 `git push` / `gh pr create`）或指向非 `/tmp` 路径的 `host_scoped` 任务。
5. **宿主沙箱说明**：
   本规程涉及绑定回环端口（`127.0.0.1`）与创建 Unix Domain Socket（`run/kilnd.sock`），在限制网络/Socket 绑定的 Agent 沙箱中须按宿主规范申请非沙箱运行（同样适用于 `pnpm test:socket`）。

---

## 2. 快速自证冒烟（每次验收必跑基线）

确保构建产物最新（若刚改过源码先跑 `pnpm build`），然后直接运行本技能自带的零副作用隔离冒烟脚本：

```bash
bash .agents/skills/verify-kiln/scripts/smoke.sh
```

该脚本自动在 `/tmp` 建立隔离 `KILN_HOME`（锁死 `providers: []`）与临时 Git 仓库，依次实测：

1. `kiln up --port <port> --no-paseo` 拉起守护进程与 `0600` 权限 `kilnd.sock`；
2. `GET /api/health`（`ok: true, mode: "local"`）与生产态 Web 静态首页 `GET /`；
3. 本地端口 Fail-Closed 反代头拦截（带 `X-Forwarded-For` 访问 `/api/bootstrap` 必须返回 `403`）；
4. `kiln space add` 注册空间、`kiln draft` 创建草稿、`kiln doctor --json` 全项体检；
5. `kiln down` 优雅停机并校验 `.pid` / `.sock` 与临时目录 100% 清理。

---

## 3. 核心功能地图（按改动影响面选测）

根据本次代码改动触及的模块，在隔离实例（保持 `kilnd` 在 `:4399` 运行）上加测对应真实场景：

| 场景编号与模块                                             | 真实入口驱动方式                                                                                                                                                              | 通过判定（可观察证据）                                                                                                                                                                                     |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **F1 守护进程生命周期与 IPC**                              | CLI：`kiln up` → `kiln status --json` → `kiln doctor --json` → `kiln down`                                                                                                    | `/api/health` 返回 `200`；`<KILN_HOME>/run/kilnd.sock` 权限为 `0600`；`down` 后进程退出且 `run/kilnd.{pid,sock,shutdown}` 全部清除                                                                         |
| **F2 项目空间探测与脚本流式执行**                          | CLI `kiln space add` 或 Web `SpaceModal`；`POST /api/spaces/:id/scripts/run`（或 `DetailView` 按 `J` 打开 `ScriptDrawer`）                                                    | `<KILN_HOME>/spaces/<id>/space.yaml` 落盘；SSE `/api/events` 实时推送脚本输出与退出码，停止后子进程树无残留                                                                                                |
| **F3 Web 工作台外壳、10 视图与编排持久化**                 | 用 `ego-browser` 打开 `http://127.0.0.1:4399`：检查 `BoardView`、按 `Cmd+K` 跳视图、在 `WorkflowView` 切模板与 17 角色阵容池、在 `SettingsView` 切主题/限额                   | 页面零白屏、Console 零未捕获异常；`<KILN_HOME>/config/{workflows,roster,limits}.yaml` 原子落盘，重启 `kilnd` 后配置不丢                                                                                    |
| **F4 草稿立项、附件与契约门禁**                            | `IntakeView` 新建草稿/上传图片/编辑 `立项设置`，或 CLI `kiln draft`；用非法路径（如 `drafts/`）测试 `validateCommitContract`                                                  | `drafts/<id>/{draft.yaml,BRIEF.md}` 生成；附件缩略图与预览正常；非法契约返回明确 `400`，合法立项生成 `tasks/<id>/card.yaml`                                                                                |
| **F5 看板四列流转、`Pause` 与 `host_scoped` 暂存审批**     | 修改任务优先级、调用 `pause` / `steer`；对指向 `/tmp/.../host-target` 的 `host_scoped` 任务在 `ResolveView` 审查 `HostStagedDiffSection` 并批准                               | `paused` 任务留在「进行中」列（不误入 `waiting`）；审批前目标原文件未变（仅在 `workspaces/<id>/staged/`），批准后生成 SHA-256 `backups/<id>/manifest.json` 并落盘                                          |
| **F6 空间账本、确定性 `RETRO` 与 `index.sqlite` 删库重建** | `LedgerView` 增改规则；终态任务调 `POST /api/tasks/:id/retro`（`{"useAi":false}`）；`kiln down` 后删除 `<KILN_HOME>/index.sqlite*` 再 `kiln up`                               | `ledger/<space>.yaml` 与 `RETRO.{yaml,md}` 落盘，`UsageView` 无 `NaN`；删库重启后从 YAML/NDJSON 100% 重建，`/api/bootstrap` 与删库前完全一致                                                               |
| **F7 双端口安全隔离、一次性 `#pair=` 配对与移动端适配**    | `kiln remote enable --remote-port 4398` + `kiln remote pair`；测试未登录访问 `:4398`、配对后调本地独占接口 `/api/settings/providers`、`remote revoke --all` 及 `390x844` 视口 | `:4398` 在 `127.0.0.1` 亦强制鉴权（未登 `401` / `RemoteAuthView`）；已登调本地独占接口返回 `403 local_only_endpoint`；`devices.yaml` 权限 `0600`；吊销即时断 SSE；`390x844` 显现底部 `Tabbar` 且零横向溢出 |
| **F8 Electron 桌面壳（改 `apps/desktop/**` 时）**          | `node scripts/qa-sandbox.mjs --mode desktop --run-id verify-dt --port 4390 --root /tmp/kiln-qa/verify-dt`（测完清理 `docs/qa/reports/verify-dt`）                             | 独立 `--user-data-dir` 启动无报错，窗口正常加载隔离 `kilnd` 工作台并响应关闭/重开                                                                                                                          |

---

## 4. 提交门禁与防漂移维护纪律

- **仓库代码门禁（提交前必跑）**：`pnpm check && pnpm typecheck && pnpm test`（触及网络/守护进程/CLI 时加跑非沙箱 `pnpm test:socket`）。
- **防漂移 vs 产品回归铁律**：
  当实跑结果与上表预期不符时，**严禁静默删改本技能的断言或跳过报错步骤来“凑绿灯”**：
  1. 若已获批的新提交有意改变了路由、状态码或交互契约 → 属于**文档漂移**，同步更新本 `SKILL.md` 与 `scripts/smoke.sh` 并实跑通过；
  2. 若产品意外破坏了原有契约或安全边界 → 属于**产品回归缺陷（Regression）**，如实报告 `fail` 及精确复现命令。

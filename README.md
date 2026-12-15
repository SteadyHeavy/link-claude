# link-claude

普通用户 Linux daemon + Cloudflare Worker/Durable Object Relay + iPhone 同源 PWA。daemon 通过官方 `@anthropic-ai/claude-agent-sdk` 控制 Claude Code，只建立到中继的 outbound WSS，不创建本地 TCP/Unix listener。

## 目录

- `apps/relay`：daemon/device 认证、一次性配对、设备吊销、epoch、Hibernation、限流与同源静态资源。
- `apps/daemon`：outbound WSS、SQLite WAL、command ID 幂等、全局 seq、workspace 串行、审批与 Agent SDK 适配。
- `apps/pwa`：React 移动 PWA，流式聊天、工具/diff、审批、workspace/session、断线补拉。
- `packages/protocol`：zod strict schema、协议版本与帧限制。
- `docs`：部署、无 root 运行、安全与测试。

## 要求

- Node.js `>=20.19 <27`（当前 Linux 验证目标为 Node 20，Windows 可用 Node 26）。
- npm workspaces；Linux 和 Windows 分别安装依赖，不能复制 `node_modules`。
- Cloudflare Workers + SQLite-backed Durable Objects。
- 真实 Claude 运行需要用户自行配置 Agent SDK 认证；mock 测试不需要凭据，也不调用真实模型。

## 构建与测试

```bash
npm ci
npm run typecheck
npm test
npm run build
```

`better-sqlite3` 固定为支持 Node 20 的 12.x。所有自动 Agent 测试使用 mock driver。

## 部署顺序

1. **Windows**：按 [docs/cloudflare.md](docs/cloudflare.md) 完成 Cloudflare 注册、2FA、`wrangler login`、enrollment secret 和部署。
2. **Linux**：按 [docs/linux.md](docs/linux.md) 初始化 daemon、启动、创建一次性配对 setup，并验证文件权限与无 listener。
3. **iPhone**：用 Safari 打开 Worker 地址，输入 setup，配对后“添加到主屏幕”，用蜂窝网络验证流式消息、审批与后台恢复。

## 本地 mock 联调

创建 `apps/relay/.dev.vars`：

```dotenv
LINK_CLAUDE_ENROLL_TOKEN=本地随机值
ALLOW_INSECURE_HTTP=true
```

构建 PWA 后运行 `npm run dev:relay:compat`（本地 mock 使用与 Ubuntu 20 兼容的 Wrangler 3.90/workerd；生产构建与部署仍使用 Wrangler 4.86）。daemon 初始化本地 Relay 时必须显式允许明文开发连接：

```bash
export LINK_CLAUDE_ALLOW_INSECURE_RELAY=true
export LINK_CLAUDE_STATE_DIR=/tmp/link-claude-local-state
node apps/daemon/dist/cli.js init --relay ws://127.0.0.1:8787 --workspace default="$PWD"
LINK_CLAUDE_ALLOW_MOCK_AGENT=true node apps/daemon/dist/cli.js run --mock-agent
```

另开终端执行 `node apps/daemon/dist/cli.js pair`，在本地页面输入 setup。`--mock-agent` 必须同时显式设置 `LINK_CLAUDE_ALLOW_MOCK_AGENT=true`，生产不得使用。

## 核心语义

- daemon token、device token 和一次性 enrollment/pairing secret 分离；Relay 只保存长效 token 的 SHA-256 哈希。
- device token 仅存在同源 HttpOnly cookie；不进入 URL、localStorage 或 JavaScript。
- daemon 的 SQLite 是 event seq、command 去重、审批与审计的权威；Relay 不恢复 Claude session，也不执行 shell。
- 同一 daemon 下所有已配对设备权限相同。
- 相同 command ID + 相同请求幂等；相同 ID + 不同请求返回 `command_id_conflict`。
- PWA 可选择 Agent SDK 的六种权限模式，默认 auto；bypassPermissions 需二次确认。未知工具和策略错误 fail closed。
- daemon 重启后活跃命令标为 `interrupted_unknown`，绝不自动重跑。任意 Bash 副作用不能保证绝对 exactly-once。
- Cloudflare 在信任边界内；首版没有 E2EE。

详见 [docs/security.md](docs/security.md) 与 [docs/testing.md](docs/testing.md)。

# 验证清单

## 自动验证

```bash
npm ci
npm run typecheck
npm test
npm run build
```

覆盖目标：

- protocol strict schema、版本、身份字段、UTF-8 帧大小与 request canonicalization。
- Relay token/hash/cookie、Origin、配对过期/单次/尝试次数、epoch、速率与发送队列。
- daemon command ID 幂等/冲突、seq 补拉、workspace 串行、审批 approve/deny/timeout/cancel、路径策略和重启恢复。
- daemon Relay HTTP CONNECT 代理覆盖 enrollment、pairing、长期 connector、Bearer/Proxy-Authorization、直连隔离、通用代理变量隔离、非法配置与错误脱敏；测试仅使用 loopback，不访问外网或真实 Claude。
- PWA reducer 的重复/乱序/gap/replay、stream 切换、assistant 校正和同 ID 重试命令生成。
- mock Agent 的 prompt → tool → approval → final，不访问真实 Claude。

依赖未安装、TypeScript/Vitest 未实际运行或 workerd/iPhone 未实测时，不能把静态代码检查报告为这些验证已通过。

## 本地端到端

可直接运行完整脚本（会构建项目、启动本地 Relay，并使用独立临时 state dir 和 mock Agent）：

```bash
npm run test:e2e
npm run test:no-listener
```

`test:e2e` 使用兼容 Wrangler/workerd 和 mock Agent；`test:no-listener` 在 Linux 上启动独立 mock daemon，检查 `ss` 无 TCP/UDP/Unix listener，并检查状态目录 `0700`、数据库/token/日志 `0600`。

手动联调步骤：

1. 构建 PWA，配置本地 `.dev.vars`，启动 Wrangler Relay。
2. 用 `LINK_CLAUDE_ALLOW_INSECURE_RELAY=true` 和独立临时 state dir 初始化 daemon。
3. 用双重显式开关启动 mock daemon，执行 `pair` 并在浏览器配对。
4. 验证普通消息和包含 `approval` 的 mock 审批消息。
5. 断网/重启 daemon，确认事件补拉、命令不自动重跑、旧 epoch 帧无效。
6. 慢设备队列溢出应断开该设备，不影响其他设备；重连后按 seq 恢复。
7. 按 [linux.md](linux.md) 检查状态权限与 daemon PID 无 TCP/Unix listener。

真实 workerd Durable Object Hibernation 需要在 Wrangler/workerd 环境验证；纯单元测试不能替代。真实 Agent SDK smoke test默认不执行，需要用户另行批准和有效模型认证。

## Windows 部署后

```powershell
curl.exe https://link-claude-relay.<你的-workers.dev子域>.workers.dev/api/health
```

确认 daemon 日志显示 Relay connected，且浏览器 `/api/me` 在配对前为 401、配对后为 200。不要把 cookie 或 token 粘贴到日志/聊天。

如使用 `LINK_CLAUDE_RELAY_PROXY`，还应在同一环境分别验证真实 `init`、mock daemon 的 data WSS 和 `pair` control WSS，并在代理侧确认 CONNECT 目标为实际 Relay 的 443 端口。使用独立 state dir 和 mock Agent，不发送真实 Claude prompt。loopback 自动测试不能替代这一步的 TLS-through-CONNECT 验证；另需用含虚拟凭据的非法代理值检查三个命令均清晰失败且错误不含凭据。

## iPhone 手测

- Safari 蜂窝网络打开 HTTPS，输入一次性 setup，完成配对。
- 添加到主屏幕，从主屏幕启动，确认 workspace/session 选择与新会话。
- 发送流式消息，展开工具输入、结果和 diff。
- 触发审批，分别测试 approve、deny、timeout；重复点击不应重复执行。
- 锁屏、切后台、切换蜂窝/Wi-Fi，恢复后应重连并补拉，不要求后台保持 WSS。
- 吊销设备后该设备 API/WSS 应失败并回到配对页；其他设备不受影响。
- daemon 重启后未完成命令显示 `interrupted_unknown`，不得自动重跑。

# Cloudflare / Windows 操作步骤

本文面向负责部署 Relay 的 Windows 操作者。Cloudflare 管理授权只留在可打开浏览器的 Windows；Linux 服务器只保存自己的 daemon token。无需 DuckDNS、acme.sh、公网端口映射、自签证书或单独申请 Durable Object。

## A. 现在即可做：账号与授权

1. 在浏览器打开 <https://dash.cloudflare.com/>，手动注册账号并完成邮箱验证。
2. 在 Cloudflare 账号安全设置中开启建议的 2FA，并妥善保存恢复码。
3. 打开 **Workers & Pages**，按页面提示设置本账号的 `workers.dev` 子域。这个名字是账号级入口，不是本项目的完整 Worker 域名。
4. 确认 Windows 已安装 Node.js 26 和 npm。不要跨系统复制 `node_modules`。
5. 在 Windows PowerShell 执行：

   ```powershell
   npx wrangler@4.86.0 login
   ```

   浏览器打开 Cloudflare 授权页后，检查域名与权限并批准。Wrangler 会将 OAuth 凭据保存在 Windows 用户目录。不要把该目录、OAuth 回调地址或任何管理凭据复制到 Linux。
6. 验证登录：

   ```powershell
   npx wrangler@4.86.0 whoami
   ```

如果账号尚未设置付款方式或当前套餐不支持预期用量，请以 Cloudflare 控制台当时显示为准；代码实现本身不需要额外审批 Durable Object。

## B. 代码就绪后：取得项目并安装

将整个项目目录复制到 Windows（排除 `node_modules`、`.wrangler` 和任何 daemon 状态目录），在项目根目录执行：

```powershell
npm ci
npm run typecheck
npm test
npm run build
```

Linux 与 Windows 各自安装原生依赖；不要复用二进制。自动测试使用 mock Agent，不会调用真实 Claude。

## C. 设置一次性 daemon enrollment secret

这个 secret 只用于首次创建 daemon，和 Cloudflare 管理 token、daemon token、device token 都不同。

1. 在 Windows 生成一个随机值，并临时保存到自己的密码管理器；不要发到聊天或提交到文件：

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   ```

2. 在项目根目录执行，按提示粘贴上面的随机值：

   ```powershell
   npx wrangler@4.86.0secret put LINK_CLAUDE_ENROLL_TOKEN --config apps/relay/wrangler.jsonc
   ```

   如果首次设置时提示 Worker 尚不存在，先执行一次 D 部分的构建与部署命令，再重新执行本步骤。不要在 secret 设置成功前初始化 daemon。

3. 暂时保留该随机值，Linux `daemon init` 时通过一次性环境变量或隐藏输入提供。初始化完成后从密码管理器删除；它不会写入 daemon 配置。
4. 如果怀疑泄露，在 Windows 重新执行 `wrangler secret put` 轮换。轮换只影响后续 daemon 注册，不影响已经注册的 daemon。

## D. 部署 Worker / Durable Object / 同源 PWA

在项目根目录执行：

```powershell
npm run build
npx wrangler@4.86.0deploy --config apps/relay/wrangler.jsonc
```

配置包含：

- Worker 名：`link-claude-relay`
- Durable Object：`DaemonObject`，SQLite-backed，每 daemon 一个实例
- 同源 Assets：`apps/pwa/dist`
- 系统自动提供受信任证书的 `workers.dev` HTTPS/WSS 地址

部署成功后执行：

```powershell
npx wrangler@4.86.0deployments list --config apps/relay/wrangler.jsonc
curl.exe https://link-claude-relay.<你的-workers.dev子域>.workers.dev/api/health
```

应返回 JSON 健康状态。之后记录完整 Relay 地址：

```text
https://link-claude-relay.<你的-workers.dev子域>.workers.dev
```

daemon 配置使用对应的 `wss://` 地址；浏览器使用 `https://`。两者都不包含 token。

## E. 交给 Linux / iPhone 的后续操作

1. Linux 按 [linux.md](linux.md) 执行 `init`，一次性输入 enrollment secret，取得并私有保存 daemon token。
2. Linux 启动 daemon，执行 `pair` 生成 10 分钟有效的一次性 setup 字符串。
3. iPhone 用 Safari 打开 Worker HTTPS 地址，输入 setup 字符串和设备名称完成配对。
4. 通过 Safari 分享菜单“添加到主屏幕”安装 PWA。
5. 用蜂窝网络验证 HTTPS、WSS、流式消息、审批、锁屏/后台后恢复。
6. 在 Linux 按 [linux.md](linux.md) 检查文件权限和 daemon 无新增监听。

## 本地开发（可选）

在项目根目录创建 `apps/relay/.dev.vars`（已被 gitignore）：

```dotenv
LINK_CLAUDE_ENROLL_TOKEN=仅用于本地的随机值
ALLOW_INSECURE_HTTP=true
```

先构建 PWA，再运行：

```bash
npm run dev:relay:compat
```

`dev:relay:compat` 使用独立的 Wrangler 3.90/workerd 运行时，兼容 Ubuntu 20 的 glibc；生产 dry-run 与部署仍使用 Wrangler 4.86。生产配置保持 `ALLOW_INSECURE_HTTP=false`。不要把本地 secret 用于生产，也不要将 `.dev.vars` 复制到源码包或提交。

## 凭据边界

| 凭据 | 保存位置 |
|---|---|
| Cloudflare OAuth / API 管理凭据 | 仅 Windows（默认 OAuth，不创建 API Token） |
| `LINK_CLAUDE_ENROLL_TOKEN` | Cloudflare secret；初始化前临时由用户保管，之后删除本地副本 |
| daemon token | 仅对应 Linux daemon 的 `0600` 文件；Relay 仅保存哈希 |
| device token | iPhone 的 HttpOnly cookie；Relay 仅保存哈希 |
| 一次性 pairing secret | 用户短暂持有，10 分钟过期且成功使用一次即失效 |

## 故障排查

- **部署提示不是最新代码**：先重新执行 `npm run build`，再 deploy。
- **健康检查 404**：确认访问的是实际部署输出中的 Worker 域名，而不是账号级 `workers.dev` 首页。
- **daemon 401**：检查是否使用了 enrollment secret 代替 daemon token；两者不可混用。
- **device 401**：cookie 缺失、设备已吊销或配对失败；重新配对，不要尝试从 JavaScript 读取 HttpOnly token。
- **WSS 失败**：先确认 HTTPS 健康检查和同源页面正常，再检查网络是否拦截 WebSocket；不要关闭 TLS 验证。
- **需要回滚**：使用 `wrangler deployments list`，再按 Cloudflare 当前控制台/CLI 指引选择已知正常部署。数据库和 DO 数据不属于静态部署回滚的一部分。

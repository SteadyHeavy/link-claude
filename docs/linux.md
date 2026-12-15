# Linux 无 root 部署与运行

本文面向共享 Linux 服务器上的普通用户。无需 sudo、systemctl 系统级配置、DuckDNS、acme.sh、公网端口映射或本地 API 端口。

## 1. 安装与构建

使用 Node.js `>=20.19 <27`。在项目目录执行：

```bash
npm ci
npm run typecheck
npm test
npm run build
```

`better-sqlite3` 使用目标 Linux 的预编译包或本机编译结果。不要从 Windows/macOS 复制 `node_modules`。如果预编译下载超时，可在已经安装 Node headers 和 Clang 的 Ubuntu 20 环境无 root 回退：

```bash
CC=clang CXX=clang++ npm rebuild better-sqlite3 --nodedir=/usr
```

如果系统的 GCC 不支持该版本所需的 C++20，可以使用 Clang；`--nodedir=/usr` 避免 node-gyp 再次下载 headers。原生模块实际加载可检查：

```bash
node -e "const Database=require('better-sqlite3'); const db=new Database(':memory:'); db.pragma('journal_mode=WAL'); db.close(); console.log('SQLite OK')"
```

## 2. 初始化 daemon

默认状态目录为 `~/.local/state/link-claude`，也可用 `LINK_CLAUDE_STATE_DIR` 或 `--state-dir` 指定。

```bash
export LINK_CLAUDE_STATE_DIR="$HOME/.local/state/link-claude"
node apps/daemon/dist/cli.js init \
  --relay wss://link-claude-relay.<你的-workers.dev子域>.workers.dev \
  --workspace default="$HOME/path/to/workspace"
```

终端会隐藏提示输入一次性 `LINK_CLAUDE_ENROLL_TOKEN`。输入在 Windows 部署时生成的 enrollment secret；它不会写入配置。也可在支持的环境通过一次性 stdin 提供，避免写入 shell history。

初始化生成：

- `config.json`：Relay、daemon ID、workspace 和模型配置，`0600`。
- `daemon-token`：该 daemon 独占 token，`0600`。
- `claude-config/`：私有 Claude Code 配置/session 目录，`0700`。
- 后续创建 `daemon.sqlite3*` 与 `daemon.log`，均为 `0600`。

生产 Relay 只接受 `wss://` 和 443，使用系统 CA。不要设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`，不要把 token 放进 URL。`ws://` 仅在本地开发且显式设置 `LINK_CLAUDE_ALLOW_INSECURE_RELAY=true` 时可用。

### Workspace 目录选择

daemon 启动时会把 `config.json` 中显式配置的 workspace 与当前 Linux 用户 home 下的第一层可见普通目录合并，供 PWA 下拉列表选择。文件、隐藏目录（如 `.ssh`、`.config`）和符号链接不会自动加入；显式配置优先，相同真实路径不会重复出现。自动目录使用基于真实路径生成的稳定 ID，支持名称中的空格和非 ASCII 字符，总数最多 100 个 workspace。

daemon 启动时会自动发现目录，网页重新连接时的 `hello` 和每次 prompt 提交前也会增量扫描；之后新建的可见目录无需重启即可出现在列表中。刷新只新增目录，不在网页刷新时移除已消失目录，避免影响 queued/running 工作；重启 daemon 会清理失效项。该过程不会修改 `config.json`，选择仍由每台设备保存在浏览器本地，不影响配对。

所有已配对设备权限相同，都可以选择列表中的目录并让 Agent 在其中工作；这不是按设备划分的目录 ACL。不要把不希望已配对设备访问的目录显式配置为 workspace。

### 可选：经局域网 HTTP CONNECT 代理

如果 Linux 直连 Relay 被网络阻断，而同一局域网的 Windows 可以访问，可在 Windows 运行仅允许该 Linux 来源和指定 Relay 目标的 HTTP CONNECT 代理，然后在 Linux 设置：

```bash
# 替换为实际代理地址
export LINK_CLAUDE_RELAY_PROXY=http://192.0.2.10:8080
```

`init`、`run` 和 `pair` 每个进程都必须看到同一个变量。未设置时保持直连；空值或非法值会明确失败，不会静默退回直连。只接受 `http://` CONNECT 代理，不读取 `HTTP_PROXY`、`HTTPS_PROXY` 或 `ALL_PROXY`。代理必须能解析并连接 Relay 的 443 端口，TLS 仍使用系统 CA 验证，不能关闭验证。

该变量只作用于 daemon 的 Relay WebSocket，不影响 Agent SDK，并会从 SDK/工具子进程环境中移除。如代理 URL 含凭据，不要把它写入项目、命令参数或日志；使用权限受限的环境配置，并避免留在 shell history。

真实模型认证不属于 Relay 配对。按官方 Claude Agent SDK 文档为该 Linux 用户配置自己的 Claude/Anthropic 认证；不要把任何 key 发到聊天或写入项目。自动 mock 联调不需要模型认证，真实模型 smoke test需用户另行批准。

## 3. 启动与配对

```bash
node apps/daemon/dist/cli.js run
```

另一个终端创建 10 分钟有效的一次性配对 setup：

```bash
node apps/daemon/dist/cli.js pair
```

在 iPhone 同源 PWA 输入 setup 与设备名称。setup 成功使用一次即失效；device token 只在 HttpOnly cookie，Relay 仅保存哈希。

开发时可使用 mock，但必须有双重显式开关：

```bash
LINK_CLAUDE_ALLOW_MOCK_AGENT=true node apps/daemon/dist/cli.js run --mock-agent
```

生产不要使用该模式。

## 4. 文件权限与状态锁

CLI 设置 `umask 077` 并显式 chmod，不依赖服务器现有 umask。检查：

```bash
stat -c '%a %n' "$LINK_CLAUDE_STATE_DIR" \
  "$LINK_CLAUDE_STATE_DIR/claude-config" \
  "$LINK_CLAUDE_STATE_DIR/config.json" \
  "$LINK_CLAUDE_STATE_DIR/daemon-token" \
  "$LINK_CLAUDE_STATE_DIR/daemon.sqlite3" \
  "$LINK_CLAUDE_STATE_DIR/daemon.log"
```

目录应为 `700`，文件应为 `600`。WAL/SHM 出现时也必须是 `600`。`daemon.lock` 防止两个 daemon 共用同一状态目录；正常停止会删除。异常退出后，只有锁中 PID 已不存在时才会清理陈旧锁，不要盲目删除仍在运行进程的锁。

## 5. 用户级 systemd（可选）

在 `$HOME/.config/systemd/user/link-claude.service` 写入与你实际路径一致的单元：

```ini
[Unit]
Description=link-claude daemon
After=network-online.target

[Service]
Type=simple
UMask=0077
WorkingDirectory=/home/<你的用户名>/link-claude
Environment=LINK_CLAUDE_STATE_DIR=/home/<你的用户名>/.local/state/link-claude
# 如使用 Relay CONNECT 代理，取消下一行注释并替换地址：
# Environment=LINK_CLAUDE_RELAY_PROXY=http://192.0.2.10:8080
ExecStart=/usr/bin/node /home/<你的用户名>/link-claude/apps/daemon/dist/cli.js run
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
```

然后执行：

```bash
systemctl --user daemon-reload
systemctl --user enable --now link-claude.service
systemctl --user status link-claude.service
journalctl --user-unit link-claude.service
```

如果 `Linger=no`，用户级服务不保证完全注销或服务器重启后常驻。若需要该能力，请与服务器管理员讨论 `loginctl enable-linger <user>`；本项目不会请求 root 或代为修改。不要通过全局 systemd 单元绕过这一边界。

## 6. 验证 daemon 无新增监听

先准确取得 daemon PID，不要使用共享机器的全局监听总数：

```bash
systemctl --user show link-claude.service -p MainPID
# 或直接运行时记录 shell 中的 daemon PID
```

将下面的 `<PID>` 替换为实际值：

```bash
ss -ltnp | grep -F "pid=<PID>,"
ss -lxnp | grep -F "pid=<PID>,"
ls -l "/proc/<PID>/fd"
```

前两条不应显示 daemon 的 TCP/Unix listener。Wrangler/Vite 本地开发服务器会监听端口，必须与生产 daemon 分开验证。获批 Bash 或用户配置的外部工具本身可以产生副作用，包括创建 listener；“无监听”指 daemon/connector 自身不调用 `listen`，不是对任意获批命令的沙箱保证。

## 7. 停止与恢复

发送一次 SIGTERM/SIGINT，等待正常停止：

```bash
systemctl --user stop link-claude.service
```

- Relay 断线：SDK run 继续，事件先写 SQLite；设备重连后按 seq 补拉。
- daemon 重启：queued/running/waiting/cancelling 命令和 pending 审批标为 `interrupted_unknown`，不自动重跑。
- 事件表首版不自动清理，数据库会增长。备份/重置前先停止 daemon；显式删除数据库会创建新 stream ID，PWA 清空旧视图并全量重建。
- 任意 Bash 在崩溃点是否已产生副作用可能无法确定，不能依赖 command ID 实现绝对 exactly-once。

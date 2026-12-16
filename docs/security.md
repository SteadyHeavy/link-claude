# 安全边界与恢复语义

## 信任模型

- Linux daemon、Cloudflare Worker/Durable Object 和已配对设备都属于信任边界。Cloudflare 可以处理明文流量，首版不实现 E2EE。
- 同一 daemon 下所有已配对设备权限相同：可查看所有 workspace/session/event，可取消命令和处理所有审批。首版不是多用户 ACL 系统。
- daemon 以当前 Linux 用户权限运行。文件路径策略不是强沙箱；获批 Bash 可执行该用户有权限执行的任意副作用。
- Relay 不执行 shell，不保存 Claude 会话恢复状态，也不是事件权威。SQLite 才是 command、seq、approval 和 audit 的权威。

## 凭据

| 值 | 用途 | 存储 |
|---|---|---|
| Cloudflare OAuth | Worker 管理/部署 | 仅 Windows Wrangler 用户目录 |
| enrollment secret | 首次注册 daemon | Cloudflare secret；用户初始化前临时持有，之后删除本地副本 |
| daemon token | daemon data/control WSS | Linux `0600` 文件；Relay 仅 SHA-256 哈希 |
| device token | 设备 API/WSS | Secure/HttpOnly/SameSite=Strict cookie；Relay 仅哈希 |
| pairing setup | 一次性设备配对 | 10 分钟 TTL、有限尝试、单次消费；Relay 仅哈希 |

长效 token 不出现在 URL、协议帧、localStorage 或日志。生产 cookie 使用 `__Host` 前缀、无 Domain、`Path=/`。浏览器状态变更 API 与设备 WSS 校验精确同源 Origin，不开放 CORS。

## 连接与路由

- daemon 只向配置中的固定 Relay 建立 outbound WSS，生产使用 443 和系统 CA。
- 可选 `LINK_CLAUDE_RELAY_PROXY` 只为 daemon Relay WebSocket 指定显式 HTTP CONNECT 代理，不读取通用代理变量、不设置全局 agent。代理是额外信任边界，应限制来源和目标；CONNECT 不关闭 Relay 的 TLS 验证。该变量及可能的代理凭据不会传入 Agent SDK/工具子进程。
- daemon/device 身份从认证连接推导；客户端命令中的自报身份不被接受。
- 每个新 daemon data 连接推进持久化 epoch 并替换旧连接。DO 每帧检查 attachment、Storage 和帧内 epoch，旧连接迟到帧无效。
- control WSS 只创建配对，不推进 data epoch。
- DO 使用 Hibernation attachment 保存小量连接元数据；注册、设备、配对和 epoch 在 Storage。无长期 DO timer，TTL 惰性检查。
- 设备离线时不排队副作用命令。发送队列、帧、速率均有上限；慢消费者被关闭后通过 seq 补拉恢复。

## 工具审批与路径

PWA 支持 Agent SDK 的 `default`、`acceptEdits`、`bypassPermissions`、`plan`、`dontAsk`、`auto` 六种权限模式，默认 `auto`。模式随每次 prompt 持久化到对应命令，修改选择器不改变已排队任务。`bypassPermissions` 需要页面二次确认，并只在对应命令中启用 `allowDangerouslySkipPermissions`；它会跳过 Claude 权限检查，风险显著。daemon 的 PreToolUse/canUseTool 和路径 deny 策略仍保留。`settingSources: []` 禁止自动加载 user/project/local 设置和其中的 hooks/MCP 配置。

- PreToolUse 审计工具名、输入和决策。
- Read/Write/Edit/Glob/Grep 等可识别路径经过 resolve/realpath containment，检查 `..`、绝对路径和已有 symlink 逃逸。
- Bash、写入、WebFetch/WebSearch/Agent（兼容 Task）等工具的模式相关 allow/ask 决策交由 Claude 原生权限引擎，需要人工决定时请求一次性批准；未知工具、无法判定路径或策略异常直接拒绝。
- approve/deny/expire/cancel 竞争通过 SQLite 条件更新决定唯一赢家。人工审批失败或超时 fail closed。
- 路径检查与文件写入之间仍可能存在文件系统竞态；这不是强隔离 sandbox。不要在高对抗 workspace 中把它当作安全容器。
- 任意 Bash 字符串不做不可靠的“路径解析沙箱”。auto 模式可能自动批准 Bash；需要人工审批时会展示命令。批准后可能发生网络、删除、listener 等副作用。

## Session 删除

Session 只能在没有 queued/running/waiting_approval/cancelling 命令时删除，删除期间拒绝同一会话的新提交。服务器删除 SQLite 中的会话、命令、审批、审计和相关事件，并清理该会话的 Claude resume/transcript 数据；其他会话保留。为避免 replay 序号空洞，幸存事件切换到新 stream 并重新连续编号，在线设备通过新 snapshot/replay 同步。

SQLite 使用 `secure_delete`，删除后尝试 checkpoint WAL。此功能不承诺 SSD/CoW 文件系统上的物理介质擦除，不删除 workspace 中由 Agent 创建或修改的项目文件，也无法删除模型服务商按自身政策保留的数据。

## 幂等与中断

相同 command ID 和相同规范化请求只执行一次业务操作；重复请求得到 duplicate ack。相同 ID 不同请求或不同设备复用得到 `command_id_conflict`。

command、session/run 状态和事件在 SQLite 事务中提交，提交后才触发外部副作用或发送。崩溃点仍可能无法确定 Bash 是否已经执行，因此不承诺绝对 exactly-once。

daemon 重启将活跃命令和 pending 审批标为 `interrupted_unknown`，不自动重放 queued prompt 或 SDK async generator。Relay 断线不等于 daemon 中断：运行继续，事件落 SQLite。

## 数据与隐私

- SQLite 保存 prompt、事件、工具输入/结果和审计，必须保持 `0600`；首版不自动清理事件，数据库会增长。
- PWA 不写聊天到 localStorage/IndexedDB，不保存 device token。完整 reload 从 seq 0 重建；页面内断线才用内存游标增量补拉。
- Service Worker 仅缓存静态 shell，不缓存 API/WS/聊天。
- iOS 后台断连是正常行为，不承诺后台在线、推送或后台审批。
- Agent SDK 子进程会按用户自己的 Claude/Anthropic 配置进行外部模型请求；这与 outbound Relay 是不同的连接，不经过 Relay 代理。

# RayNeo iO · Hermes 助手

适用于 **雷鸟（RayNeo）iO 智能眼镜** 的 Hermes Agent 插件（`.rpk`）与 **macOS 本机中转部署服务**。

手机端与眼镜端共用同一段对话，支持眼镜语音与手机打字、图片收发、任务进行中插话补充（Steer）、阶段进度汇报以及工具审批；Mac 端仅使用 Node.js 内置模块提供轻量中转，直接复用本机已有的 Hermes 模型、工具、记忆与审批配置。

- 应用包名：`com.suixin.hermes`
- 当前版本：`1.0.1+1`
- 开源协议：[MIT](LICENSE)

---

## 核心特性

- **双通道安全连接与多主机切换**
  - **局域网 / Tailscale IP 直连（WSS，推荐）**：基于 RayNeo SDK `WebSocketClient` + 64 位 SHA-256 证书指纹校验，终端直接打印二维码，手机「扫码填入」即可连接，**所有人免修改配置、免重打包**。
  - **Tailscale Serve 私网 HTTPS（443）**：通过本机回环 + Tailscale 系统扩展身份核验绑定指定 Android 节点，支持私网分发 `.rpk`。
  - 手机端支持保存多台电脑记录，启动自动重连上次地址，聊天页顶栏点击「切换」随时切换或删除。
- **眼镜端极简交互与可配置开关**
  - 黑底单绿 HUD（`540 × 220`），默认隐藏按钮并最大化正文区；转动/单击旋钮或说「打开选项」即可在底部唤出横向可滑动选项栏，3 秒无操作自动隐藏。
  - 提供「自动开麦」「暂停/断线口令窗口」「语音审批「允许」」「说话预览上镜」「流式回复上镜」5 个独立开关（默认全开）以及「眼镜麦 / 手机麦」切换；思考与回答期默认关麦，静置按固定规则自动降亮至 40% / 30%（不纯黑）。
- **语音、图片与任务控制**
  - 支持「雷鸟宿主转文字（默认）」与「直接发送语音给 Hermes（由本机 Hermes 内置 STT 自动识别中英文）」两种模式。
  - 支持自定义语音指令（如触发词映射到 `/new` 等斜杠命令）。
  - 支持相册选图与拍照发送（单条最多 4 张），自动接收并预览 Hermes 返回的图片。
  - 支持本轮公开阶段汇报（眼镜短句 + 手机完整进度）、任务中不打断追加说明（Steer）、断线按游标无缝重连，以及工具审批（眼镜逐页核对后可语音「允许」单次批准，或由手机端处理）。

---

## 目录结构

```text
rayneo-hermes/
├── manifest.json            # RPK 应用清单（权限、场景策略、可选 HTTPS 域名白名单）
├── src/                     # 雷鸟 RPK 前端源码（TypeScript）
│   ├── main.ts              # 插件入口与双端场景生命周期
│   ├── PhoneScene.ts        # 手机端连接管理、聊天、图片、设置与审批界面
│   ├── GlassesScene.ts      # 眼镜端单绿 HUD 与底部可滑动选项栏
│   ├── assistant.ts         # 双端共享会话状态机与交互调度
│   ├── client.ts            # HTTPS / LAN WSS RPC 客户端
│   ├── profiles.ts          # 地址解析、二维码解析与连接列表持久化
│   ├── speech.ts            # 语音口令、自定义指令与 ASR 封装
│   ├── audio.ts             # 本地 VAD 录音与直传 Hermes STT 采集
│   ├── display.ts           # 眼镜分页与低频批量刷屏策略
│   └── session.ts           # 共享 Assistant 实例
├── mac/                     # 本机中转服务（零第三方运行时依赖，qrcode 仅用于打印二维码）
│   ├── server.mjs           # 常驻服务入口（默认仅 Tailscale 回环，显式开关启用 LAN WSS）
│   ├── manage.mjs           # 平台分发：darwin 走 manage-macos.mjs，其余走 manage-linux.mjs
│   ├── manage-macos.mjs     # macOS：LaunchAgent 安装/启停、Tailscale Serve、配对与二维码输出
│   ├── manage-linux.mjs     # Linux：systemd --user 单元安装/启停与连接信息输出
│   ├── manage-shared.mjs    # 两个平台共用：证书指纹探针、连接信息与二维码 payload
│   ├── bridge.mjs           # HTTP / WSS 路由、SSE 代理、Steer 与事件游标
│   ├── hermes.mjs           # 本机 Hermes Runs API 检查与 ~/.hermes/.env 初始化
│   ├── access.mjs           # 设备绑定、令牌签发与摘要校验
│   ├── identity.mjs         # Tailscale 系统扩展回环归属与 whois 节点核验
│   ├── lan-tls.mjs          # 自签名 ECDSA P-256 证书生成与指纹计算
│   ├── media.mjs            # 入站/出站图片校验、预览图压缩与 SSRF/路径防护
│   ├── stt.mjs              # 调用本机 Hermes STT 的隔离常驻 Worker
│   └── ws.mjs               # 纯 Node RFC 6455 WebSocket 服务端实现
├── res/                     # 图标与中英文字符串资源
├── test/                    # 单元、模拟宿主、打包产物与联调测试
├── scripts/                 # Linux 依赖安装脚本（Pillow / faster-whisper + 模型）
├── stt/                     # Hermes HERMES_LOCAL_STT_COMMAND 用的转写脚本（Linux 可选）
├── 启动局域网直连.command     # 双击启动：局域网 / Tailscale IP 直连 WSS（推荐）
├── 启动.command              # 双击启动：Tailscale Serve 443 私网 HTTPS 模式
├── 配对.command              # 双击运行：Tailscale 模式下绑定目标 Android 手机
└── 停止.command              # 双击运行：停止中转 LaunchAgent 并关闭 Serve 路由
```

---

## 环境要求

- **中转端（macOS / Linux）**
  - macOS（依赖 `launchctl`、`openssl`、`sips`）或 Linux（依赖 `systemd --user`、`openssl`、`ss`，图片转码用 Pillow）
  - Node.js `>= 24.11.0`
  - 已安装并运行 [Hermes Agent](https://hermesagent.com/docs/user-guide/features/api-server)（CLI 默认位于 `~/.local/bin/hermes`，网关处于运行状态）
  - 如使用方式 B（Tailscale Serve 443 HTTPS），需安装 macOS 独立版 Tailscale（系统扩展）与 `/usr/local/bin/tailscale`
- **手机与眼镜端**
  - Android 手机（安装雷鸟宿主应用，并连接雷鸟 iO 眼镜）
  - 自行构建 RPK 时需运行 `npm ci` 安装 `@rayneo/rapp-pack@1.0.0`

---

## 快速开始

### 0. 让 AI 自动部署本机中转（可选）

使用带终端能力的 AI 助手（Claude Code、Codex、Cursor 等）时，可直接复制以下提示词：

```text
请根据 https://github.com/KeepDreamHCQ/reyneo-io-plugin-hermes.git（若已在仓库内直接使用当前目录）在本机部署并启动 RayNeo iO · Hermes 助手的中转服务。先阅读 README.md 和 mac/ 下的脚本，按以下要求执行：

1. 检查环境：macOS 走 LaunchAgent（launchctl/sips），Linux 走 systemd --user + Pillow（非两者请先停下说明并询问是否适配）；确认 Node.js >= 24.11.0、Hermes 网关正在运行；若 ~/.hermes/.env 权限过宽先改为 600。
2. 准备目录：如未克隆，请克隆到固定目录（如 ~/rayneo-hermes，勿放临时目录，LaunchAgent 会直接引用 mac/server.mjs）；仅部署中转无需 npm ci。
3. 启动服务：默认使用局域网/Tailscale IP 直连 WSS，运行 npm run start:lan（保持 RAYNEO_WSS_LAN_ONLY=1）；除非我明确要求，不要切到 443 域名模式。
4. 冲突与安全：遇端口（8642/8787/8788）、.env 配置、Hermes 网关忙碌或已有启动项冲突时，先停下问我，不要强杀进程或覆盖配置；严禁输出 ~/.hermes/.env、API_SERVER_KEY、lan-key.pem 或令牌，严禁开启 Tailscale Funnel。
5. 验收输出：确认中转服务正常运行（macOS 看 `com.suixin.hermes.bridge`，Linux 看 `systemctl --user status rayneo-hermes-bridge`）、8788 端口已监听、数据目录下的 `error.log` 无报错后，运行 npm run info:lan，把部署路径、局域网/Tailscale 地址、64 位证书指纹、快捷粘贴串（IP:8788#指纹）及查看/停止命令发给我。
```

### 1. 安装依赖与获取 RPK

方式一：直接从本仓库的 **GitHub Releases** 下载已打包好的 `rayneo-hermes.rpk`（适合方式 A 局域网 / Tailscale IP 直连，免重打包）。

方式二：从源码本地构建：

```sh
git clone https://github.com/KeepDreamHCQ/reyneo-io-plugin-hermes.git
cd reyneo-io-plugin-hermes
npm ci
npm run build
```

构建产物位于 `build/rayneo-hermes.rpk`。

> 注意：请将本仓库放在固定目录后再启动中转服务，macOS 登录启动项（LaunchAgent）会直接引用工程内的 `mac/server.mjs`。

---

### 2. 启动 Mac 中转并连接（两种方式任选，可同时保存切换）

#### 方式 A：局域网 / Tailscale IP 直连 WSS（推荐，免改配置免重打包）

1. 确保 Mac 唤醒且 Hermes 网关在运行，在仓库目录双击 **`启动局域网直连.command`**，或运行：
   ```sh
   npm run start:lan
   ```
   首次启动会自动完成以下操作：
   - 若 `~/.hermes/.env` 缺少本地 API 配置，自动补齐 `API_SERVER_ENABLED=true`、`API_SERVER_HOST=127.0.0.1`、`API_SERVER_PORT=8642` 与随机 `API_SERVER_KEY`（需确保 `~/.hermes/.env` 权限为 `600`）。
   - 在 `~/Library/Application Support/RayNeoHermes/` 生成持久化自签名证书（ECDSA P-256），注册并启动 LaunchAgent 监听 `8788` 端口（默认开启 `RAYNEO_WSS_LAN_ONLY=1`，仅允许私网局域网与 Tailscale `100.64.0.0/10` 网段连接）。
   - 在终端打印本机局域网 IP、Tailscale IP、64 位证书指纹与**连接二维码**（后续可随时运行 `npm run info:lan` 重新查看）。
2. 将 `rayneo-hermes.rpk` 导入手机雷鸟宿主并打开插件：
   - 点击 **「扫码填入」** 扫描 Mac 终端二维码，自动填好 IP、模式和证书指纹；也可手动输入 `IP`（或直接粘贴 `IP:端口#指纹`）并填写 64 位证书指纹。
   - 点击 **「连接并绑定」**，在宿主弹出的证书信任提示中确认允许即可进入对话。
3. 如手机与 Mac 不在同一局域网但都登录了 Tailscale，可选择 **「公网地址」**，填入 Mac 的 Tailscale IP（`100.x.y.z`）与证书指纹走 WSS 直连，同样无需重打包。

#### 方式 B：Tailscale Serve 私网 443 HTTPS（可选）

适合希望通过 Tailscale 域名走 443 HTTPS、并按 Android 设备节点 ID 严格绑定的场景：

1. 将 `manifest.json` 中 `networkHosts` 里的占位域名 `your-mac.tailnet.ts.net` 改为你自己的 Mac Tailscale MagicDNS 域名（例如 `my-mac.tailxxxxx.ts.net`），然后重新构建：
   ```sh
   npm run build
   ```
   > 仅在临时启动中转服务时，也可通过环境变量 `RAYNEO_TAILSCALE_DOMAIN` 指定域名，但手机端访问 443 HTTPS 仍必须在 `manifest.json` 的 `networkHosts` 中声明该域名并重新打包 RPK。
2. Mac 与手机用同一 Tailscale 账号登录，双击 **`启动.command`**（或运行 `npm run start`）开通 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)。若弹出授权页面，请**取消勾选 Tailscale Funnel**，仅启用 **Enable HTTPS**。
3. 双击 **`配对.command`**（或运行 `npm run pair`），在终端选择要绑定的 Android 手机（换机时重新执行即可）。
4. 在手机插件连接页选择 **「公网地址」**，填入上述 Tailscale 域名（指纹留空），点击 **「连接并绑定」**。

### 3. 停止中转服务

双击 **`停止.command`** 或运行：

```sh
npm run stop
```

该命令会卸载本项目的 LaunchAgent 并关闭本项目占用的 Tailscale Serve 443 路由，不会停止原有的 Hermes 网关。

---

### Linux 部署（systemd --user）

Linux 上只支持**方式 A 局域网 / Tailscale IP 直连 WSS**（`manage.mjs` 会按平台分发到 `mac/manage-linux.mjs`），不需要 Tailscale Serve 与 `.command` 脚本。

```sh
git clone https://github.com/KeepDreamHCQ/reyneo-io-plugin-hermes.git ~/rayneo-hermes
cd ~/rayneo-hermes
npm ci

# 可选：图片转码（HEIC→JPEG）与 Hermes 本地 STT
bash scripts/setup-linux-deps.sh images   # Pillow + pillow-heif -> .pydeps
bash scripts/setup-linux-deps.sh stt      # faster-whisper + small 模型 -> .stt-venv / stt/models

npm run start:lan        # 写入 ~/.config/systemd/user/rayneo-hermes-bridge.service 并启动
npm run info:lan         # 查看服务状态、地址、指纹与二维码（图片存 ~/.local/share/RayNeoHermes/pair-qr.png）
npm run stop             # 停止并禁用该单元，不影响 hermes-gateway
```

与 macOS 的差异：

- 服务由 systemd 用户单元 `rayneo-hermes-bridge.service` 常驻（`Restart=always`）。需要 `loginctl enable-linger` 才能在未登录时保持运行。
- Hermes 网关被视为**外部服务**：`ensureHermes()` 只校验 Runs API 可达（端口从 `~/.hermes/.env` 的 `API_SERVER_PORT` 读取，默认 8642），不会改写 `.env`、也不会重启网关。
- 数据目录为 `$XDG_DATA_HOME/RayNeoHermes`（默认 `~/.local/share/RayNeoHermes`），日志是其中的 `error.log`。
- 图片转码走 `.pydeps` 里的 Pillow + pillow-heif（`sips` 是 macOS 专有）。
- 语音口令依赖 Hermes 侧的 STT：`scripts/setup-linux-deps.sh stt` 会打印一行 `HERMES_LOCAL_STT_COMMAND=`，加进 `~/.hermes/.env` 即可让 Hermes 用本地 faster-whisper 转写。

---

## 中转服务环境变量

出于安全默认原则，`mac/server.mjs` 默认仅启动已配置 `owner.json` 的回环 HTTP 服务（`127.0.0.1:8787`），**不会自动开启局域网监听或生成证书**，仅在管理员显式传入 `RAYNEO_ENABLE_LAN=1` 时启用直连 WSS。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RAYNEO_ENABLE_LAN` | 未启用 | 设为 `1` 才启用直连 WSS 监听与自签名证书生成 |
| `RAYNEO_LAN_PORT` | `8788` | 直连 WSS 监听端口 |
| `RAYNEO_WSS_LAN_ONLY` | 未开启（`start:lan` 已设为 `1`） | 设为 `1` 时，WSS 仅接受私网局域网（`10/8`、`172.16/12`、`192.168/16`、`127/8`、`::1`）与 Tailscale（`100.64/10`）来源；若需公网 IP 直连，请手动运行 `RAYNEO_ENABLE_LAN=1 npm run start` |
| `RAYNEO_TAILSCALE_DOMAIN` | 读取 `manifest.json` 首项 | 覆盖 Tailscale Serve 校验用的本机 MagicDNS 域名 |

---

## 眼镜语音口令与操作

### 发送消息

- 说话时手机端实时更新草稿，支持跨句拼接；整句终稿末尾说出 **「发送」**、**「发送消息」** 或 **`over over`** 即可提交（口令本身不会发给 Hermes，单条正文上限 4096 字符）。
- 手机端底部输入框可直接打字或发图（最多 4 张），无眼镜或未授麦克风权限也可使用。
- 任务运行期间默认立即关麦：手机端仍可直接打字追加补充内容；眼镜端可单击旋钮在选项栏选 **「插入对话」** 临时开麦补充，说「发送」直接追加而不打断原任务。

### 内置语音口令

在「正在聆听」、「仅口令」或「插入对话」状态下单独说出口令即可执行，无需加「发送」：

| 直接说 | 效果 |
| --- | --- |
| 暂停、暂停聆听 | 暂停听写并保留草稿（开启「暂停/断线口令窗口」时保留最多 60 秒仅口令窗口，再说「暂停」立即关麦；关闭时直接关麦） |
| 继续、继续聆听 | 在上述窗口内恢复听写（已彻底关麦时需点击「继续」） |
| 插入对话 | 任务进行中临时开麦拼接补充内容，说「发送」追加后自动关麦 |
| 上一页、下一页、翻页 | 翻阅镜上多页回复或长草稿（不循环） |
| 第一页、首页、最后一页、末页 | 跳转到首尾页 |
| 清空草稿、重新输入 | 清除当前语音草稿，保留手机输入框内容 |
| 停止回答、停止 | 请求中断当前任务（不撤销已执行的操作） |
| 重连、重新连接 | 断线后按原请求号与游标恢复当前任务，不重复提交 |
| 显示界面、唤醒、唤醒界面 | 思考精简模式下展开完整镜上界面 |
| 打开选项、显示选项、打开菜单、显示菜单、打开指令、显示指令 | 呼出底部横向可滑动选项栏（3 秒无操作或执行后自动隐藏） |
| 关闭选项、隐藏选项、关闭菜单、隐藏菜单、关闭指令、隐藏指令 | 隐藏底部选项栏（面板打开时也可直接说「返回 / 关闭 / 隐藏 / 取消」） |
| 结束、结束对话 | 清空本次会话显示并停止收音 |
| 允许 | 开启「语音审批「允许」」且在眼镜麦语音轮次、眼镜可见、当前审批允许单次批准并已逐页看完时，在限时窗口内单次批准当前操作 |

### 手机端设置项

点击手机聊天页右上角设置图标可配置并持久化：

- **默认麦克风**：「眼镜麦（默认）」/「手机麦」
- **眼镜交互开关**（默认全部开启，各自独立持久化）：
  - `自动开麦`：连接就绪、重新亮屏或答完后是否自动开麦（关闭后需手动按旋钮说话）
  - `暂停/断线口令窗口`：语音暂停或断线后是否保留 60 秒仅口令监听窗口
  - `语音审批「允许」`：审批到达时是否开启 25 秒眼镜语音批准窗口
  - `说话预览上镜`：说话过程中是否将临时识别预览同步到眼镜
  - `流式回复上镜`：回答过程中是否分批将流式正文刷新到眼镜（关闭则完稿后一次性上镜）
- **语音输入模式**：「雷鸟转文字（默认）」/「直接发送语音给 Hermes（使用本机 Hermes STT，不修改 `~/.hermes/config.yaml`）」
- **语音指令管理**：查看、禁用/恢复内置指令，或新增自定义触发词（整句命中直接向 Hermes 发送对应内容，如 `/new`）

---

## 安全说明

- **源码零密钥**：仓库与发布版 RPK 均不包含个人域名、证书私钥、设备令牌或 Hermes `API_SERVER_KEY`。
- **本机敏感数据隔离**：
  - LaunchAgent 路径：`~/Library/LaunchAgents/com.suixin.hermes.bridge.plist`
  - 运行时凭证与证书目录：`~/Library/Application Support/RayNeoHermes/`（目录权限 `700`，敏感文件权限 `600`）
  - 错误日志 `error.log` 仅记录时间、连接阶段与状态码，不记录对话正文与令牌。
- **连接与媒体防护**：
  - Tailscale Serve 模式通过系统扩展进程与 `nettop` + `tailscale whois` 校验回环来源与 Android 稳定节点 ID，显式拒绝开启 Funnel 的 443 路由。
  - 出站图片解析（`mac/media.mjs`）拦截私有网段/回环/Tailscale 域名 SSRF，并禁止读取 `~/.ssh`、`~/.hermes/.env`、Keychains 等敏感本地路径。
- **使用提醒**：请仅在可信的个人局域网或私人 Tailscale 网络中绑定可信手机；手机丢失时请及时清理 `~/Library/Application Support/RayNeoHermes/lan-devices.json` 并在 Tailscale 后台撤销该设备。

---

## 本地开发与验证

```sh
npm ci
npm run lint     # 检查权限声明与代码规范
npm run check    # TypeScript 类型检查
npm test         # 运行单元测试（模拟宿主与模拟 Hermes 网关，需允许本地回环端口）
npm run build    # 构建 build/rayneo-hermes.rpk
npm run verify   # 校验 RPK 签名并在模拟宿主中运行打包后的真实入口
```

如需针对本机真实 Hermes 做两轮无工具端到端连通测试（会产生模型调用），可手动运行：

```sh
node test/live.mjs
```

---

## 常见问题排查

- **启动提示 `~/.hermes/.env` 权限问题**：执行 `chmod 600 ~/.hermes/.env` 后重试。
- **插件提示「Hermes 未就绪」**：在 Mac 终端执行 `hermes gateway status` 确认网关已启动且 API 监听在 `127.0.0.1:8642`，再重新启动中转。
- **局域网直连失败或扫码无响应**：确认手机与 Mac 在同一 Wi-Fi（路由器未开启 AP 隔离）、macOS 防火墙允许 Node 接受入站连接，并用 `npm run info:lan` 核对当前 IP 与 64 位证书指纹。
- **Tailscale 443 模式提示 403 或打不开**：运行 `tailscale serve status` 确认 443 指向 `http://127.0.0.1:8787` 且未开 Funnel；确保两端登录同一账号、手机无设备标签（Tags），并重新运行 `npm run pair` 绑定。
- **提示「已送达，回复读取失败」**：任务已提交成功，直接点击 **「重连」** 按原请求号续读结果，避免重复发送可能产生副作用的指令。

---

## 参考文档

- [Hermes Runs API](https://hermesagent.com/docs/user-guide/features/api-server)
- [雷鸟开发者文档](https://open.rayneo.cn/portal/guide/index.html)
- [Tailscale Serve 文档](https://tailscale.com/docs/features/tailscale-serve)

## License

[MIT](LICENSE)

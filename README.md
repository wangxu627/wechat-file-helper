# WeChat File Helper（SSH 公私钥免密版）

轻量跨设备文件与文本传输助手（类似微信文件传输助手），采用 **标准 OpenSSH Ed25519 公私钥挑战-响应机制** 进行鉴权：

- **私钥** 仅保存在客户端浏览器本地，绝不经过网络传输；
- **公钥**（`ssh-ed25519 ...`）配置到服务端的 `authorized_keys` 文件即可免密登录，修改文件**即时生效**（新增即授权，删除即踢下线，无需重启服务）；
- 兼容标准 OpenSSH `id_ed25519` / `id_ed25519.pub` 密钥，支持直接复用 `~/.ssh/authorized_keys`；
- 纯 JS Ed25519 签名（不依赖 HTTPS 专属的 `crypto.subtle`），**Android 手机通过局域网 HTTP 也能直接调试使用**；
- 零第三方后端运行时依赖（仅 Node.js 内置模块），支持文本、图片粘贴、文件上传下载与 SSE 多端实时同步；
- **自动过期与容量清理提醒**：文件超过 7 天或总文件大小超过 100 MB 时（两项阈值均可在页面和环境变量中配置），每次使用自动弹出强提醒并列出待清理文件，支持一键批量删除。

## 目录结构

```text
server/
  index.mjs     # HTTP 服务：API、文件流式上传下载、SSE 实时推送、生产静态资源托管
  auth.mjs      # OpenSSH Ed25519 authorized_keys 解析、挑战-响应验签、HMAC 会话
  storage.mjs   # 消息持久化、清理规则配置与安全文件存储
  keygen.mjs    # 终端随机密钥对生成工具
  dev.mjs       # 本地联调启动脚本（同时拉起前端 Vite 与后端服务）
src/
  lib/ssh-key.ts            # 浏览器端 Ed25519 密钥生成/签名/OpenSSH 格式编解码
  lib/cleanup.ts            # 文件过期与总容量阈值分析逻辑
  lib/api.ts                # 鉴权握手、消息/文件传输与 SSE 订阅客户端
  components/AuthView.tsx   # SSH 密钥登录页（本机公钥展示 / 导入已有私钥 / 本地一键测试）
  components/KeyModal.tsx   # 密钥信息查看与私钥导出备份弹窗
  components/CleanupModal.tsx  # 过期/超限文件强提示与一键批量清理弹窗
  components/FileHelperChat.tsx  # 文件传输助手主界面
```

## 本地开发与测试

```bash
pnpm install
pnpm dev
```

启动后访问：
- 本机浏览器：`http://localhost:5175`
- 同一局域网 Android 手机：`http://<本机局域网IP>:5175`

本地 `pnpm dev` 默认开启 `DEV_AUTO_AUTH=1`，登录页会显示 **「本地测试：一键授权此公钥并登录」** 按钮：
- 它会将浏览器随机生成的 `ssh-ed25519` 公钥写入 `server/data/authorized_keys`，随后走完整的 SSH 挑战-响应验签登录流程；
- 也可以在终端用 `pnpm keygen`（或 `pnpm keygen my-phone --authorize`）生成随机测试密钥对，用来测试「导入已有私钥」流程。

## 服务器部署（生产环境）

1. 构建前端并启动单进程服务（无需开启 `DEV_AUTO_AUTH`）：

```bash
pnpm install
pnpm build
PORT=3001 pnpm start
```

2. 配置授权公钥（二选一）：
   - **默认独立文件**：将各设备页面展示的 `ssh-ed25519 ...` 公钥追加到 `server/data/authorized_keys`（每行一个）：
     ```bash
     echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... android-a1b2' >> server/data/authorized_keys
     ```
   - **直接复用服务器现有 SSH 公钥文件**：启动时指定环境变量：
     ```bash
     AUTHORIZED_KEYS_PATH=/root/.ssh/authorized_keys PORT=3001 pnpm start
     ```

3. Android 等新设备首次使用：
   - 浏览器打开部署地址，页面会自动在手机本地生成一对 Ed25519 密钥；
   - 点击「复制公钥」，把公钥追加到服务端的 `authorized_keys`；
   - 点击「使用本机私钥签名登录」即可免密进入，后续再次打开自动登录。
   - 若想在多台设备复用同一把密钥，可在已登录设备的右上角密钥弹窗中导出私钥，在新设备切换至「导入已有私钥」即可。

## 可选环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `3001` | 监听端口 |
| `DATA_DIR` | `./server/data` | 数据、上传文件与默认 `authorized_keys` 目录 |
| `AUTHORIZED_KEYS_PATH` | `<DATA_DIR>/authorized_keys` | 自定义公钥文件路径（可直接指向 `~/.ssh/authorized_keys`） |
| `MAX_UPLOAD_MB` | `50` | 单文件上传大小上限（MB） |
| `FILE_RETENTION_DAYS` | `7` | 默认文件保留天数阈值（超过后弹窗提醒清理，可在页面调整并持久化） |
| `FILE_MAX_TOTAL_MB` | `100` | 默认总文件大小上限（MB，超过后弹窗提醒清理，可在页面调整并持久化） |
| `SESSION_SECRET` | 自动持久化生成 | 会话签名密钥 |
| `DEV_AUTO_AUTH` | 关闭（仅 `pnpm dev` 开启） | 生产环境请勿设置为 `1` |

## 已知问题与后续规划

详见 [ROADMAP.md](ROADMAP.md)。

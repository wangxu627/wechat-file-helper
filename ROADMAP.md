# 问题清单与后续开发规划

本文档基于当前代码实现梳理出**已存在的问题与隐患**、**未完成项**，以及**分阶段后续优化开发建议**。

---

## 一、当前存在的问题与隐患

### 🔴 高优先级（安全与可靠性，公网部署前建议修复）

1. **移除公钥后，已建立的 SSE 长连接不会被实时断开**
   - [server/index.mjs](server/index.mjs#L265-L289) 仅在建立 `/api/events` 连接时校验一次 `getAuthDevice(req)`；后续从 `authorized_keys` 删除该设备公钥后，REST 接口会立即返回 401，但**已打开的 SSE 连接仍会继续收到新消息广播**，直到客户端断线重连。
   - **建议**：在 `sseClients` 中保存 `{ res, fingerprint }`，广播或心跳时校验该 `fingerprint` 是否仍在 `authorized_keys` 中，不在则立即 `res.end()`。

2. **鉴权接口缺少速率限制（防刷 Challenge 导致 DoS）**
   - [server/index.mjs](server/index.mjs#L202-L232) 的 `/api/auth/challenge` 和 `/api/auth/verify` 无 IP 限流；`server/auth.mjs` 虽限制了 `MAX_PENDING_CHALLENGES = 1000`，但恶意请求高频调用 `/api/auth/challenge` 会迅速驱逐正常用户的挑战记录。
   - 同时 [server/index.mjs](server/index.mjs#L194-L200) 的 `/api/health` 公开返回了 `authorizedKeysCount`，建议仅在本地调试或去掉数量暴露。

3. **Cookie 鉴权缺少 `Origin` 校验与基础安全响应头**
   - [server/index.mjs](server/index.mjs#L128-L140) 通过 `HttpOnly; SameSite=Lax` Cookie 鉴权，建议对 `POST`/`PUT`/`DELETE` 补充同源 `Origin` 检查，并统一返回 `X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` 等安全响应头。

4. **客户端私钥明文保存在 `localStorage`**
   - [src/lib/ssh-key.ts](src/lib/ssh-key.ts#L285-L287) 将 Ed25519 私钥种子以 Base64 明文存入 `localStorage`：一旦存在同源 XSS 或恶意扩展即可读取；且在 Android 微信内置浏览器、无痕模式或清理浏览器缓存后容易丢失（首次进入时尚未强制提示导出备份）。

5. **仅支持无密码 `ssh-ed25519` 密钥**
   - [server/auth.mjs](server/auth.mjs#L88-L125) 忽略 `ssh-rsa` / `ecdsa-sha2-*` 等常见公钥；[src/lib/ssh-key.ts](src/lib/ssh-key.ts#L197-L199) 不支持带 passphrase 的 `id_ed25519`。如果部署时直接指向 `~/.ssh/authorized_keys` 且原有密钥为 RSA 或带密码短语，无法直接复用。

---

### 🟡 中优先级（边界 Bug 与真实使用体验问题）

6. **多文件发送失败时会丢失待发队列并泄漏 Blob URL**
   - [src/components/FileHelperChat.tsx](src/components/FileHelperChat.tsx#L237-L261) 点击发送时立刻执行 `setPendingFiles([])`；若一次选了 3 个文件而第 2 个上传失败，第 2、3 个文件直接从队列消失且其预览 `URL.createObjectURL` 不会被 `revokeObjectURL` 释放。
   - 同时上传过程缺少实时进度条与取消按钮，大文件（如 30~50 MB）上传时只能看到「发送中」。

7. **超大文件上传未预先校验 `Content-Length`，中途断开可能丢失 413 提示**
   - [server/storage.mjs](server/storage.mjs#L160-L167) 是在流式写入超出 `maxBytes` 后调用 `req.destroy()`，在部分代理/浏览器下会触发 TCP Reset，前端只能拿到笼统的 `Failed to fetch` 而不是明确的「文件超出 50 MB 限制」提示。应在开始写盘前先检查 `Content-Length` 快速返回 `413`。

8. **`uploads/` 缺少孤儿文件对账清理，磁盘无硬上限保护**
   - 如果进程在写入 `uploads/<fileId>` 后、更新 `messages.json` 前异常退出，会留下无引用的孤儿文件——它们既占磁盘，又不会被 `messages.json` 统计进 100 MB 配额与清理弹窗。
   - 另外目前的 `FILE_MAX_TOTAL_MB`（100 MB）仅是提醒阈值，缺少可选的硬上限（如达到上限的 200% 拒绝新上传），小硬盘 VPS 存在被误撑满的风险。

9. **过期提醒存在「页面常驻不刷新」与「客户端时钟偏差」两个盲区**
   - [src/components/FileHelperChat.tsx](src/components/FileHelperChat.tsx#L183-L186) 的 `analyzeStorage` 仅在 `messages` 或 `storageConfig` 变化时重算，PC 端页面一直挂着跨天时不会定时触发新过期提醒。
   - [src/lib/cleanup.ts](src/lib/cleanup.ts#L51-L75) 使用浏览器本地 `Date.now()` 与服务端 `createdAt` 比较，若手机系统时间偏差较大，会误判过期。

10. **文件下载不支持 HTTP `Range` 断点续传**
    - [server/index.mjs](server/index.mjs#L327-L347) 未处理 `Range` 请求头，移动弱网下载大文件无法续传，视频/音频也无法在线拖动进度条。
    - 顺带小问题：[server/index.mjs](server/index.mjs#L184-L188) 的 `serveStatic` 对 `HEAD` 请求仍然 `pipe` 了文件内容，应直接 `res.end()`。

11. **单文件 `messages.json` 全量读写 + 前端无分页**
    - [server/storage.mjs](server/storage.mjs#L71-L79) 每次收发/删除都全量序列化整张消息表；前端 [src/components/FileHelperChat.tsx](src/components/FileHelperChat.tsx#L454-L545) 一次性渲染全部历史记录。长期使用消息上千条后会明显卡顿且写盘变慢。

---

### 🟢 低优先级（细节打磨与工程化）

12. **自动化测试尚未固化到仓库内**：仓库里缺少 `tests/` 目录与 `pnpm test` 命令。
13. **UI/交互细节**：
    - `<textarea rows={1}>`（[src/components/FileHelperChat.tsx](src/components/FileHelperChat.tsx#L614-L627)）输入多行时不会自适应增高；
    - 图片点击仅跳新标签页，缺少应用内灯箱预览（缩放/左右切换）；
    - 删除单条消息无二次确认或「3 秒撤销」防误删；
    - 缺少深色模式切换开关（[src/index.css](src/index.css#L79-L111) 已定义 `.dark` 变量，但界面未暴露切换按钮）；
    - 清理弹窗仅管理文件，未提供「清空旧文本消息」入口。

---

## 二、未完成项（距离「顺手好用的自托管工具」还缺的部分）

| 模块 | 当前状态 | 缺失内容 |
| --- | --- | --- |
| **部署与运维配套** | 仅支持 `pnpm build && pnpm start` 手动运行 | 缺少 `Dockerfile`、`docker-compose.yml`（挂载数据卷）、`systemd` 服务模板、Nginx / Caddy HTTPS 反代配置示例（特别要配 `proxy_buffering off` 保证 SSE 不被缓存、`client_max_body_size` 放宽上传限制） |
| **设备与公钥在线管理** | 只能 SSH 登服务器手工编辑 `authorized_keys` | 缺少在已登录 Web 端查看所有已授权设备列表、修改备注、在线撤销某个设备、查看最近活跃时间 |
| **新设备免命令行接入** | Android 需复制公钥再手工贴到服务器 | 缺少「已登录电脑扫码 / 输入一次性配对码审批 Android 公钥」的配对流（仍保持 100% 标准 SSH 公私钥验证，只是把“写 `authorized_keys`”做成已授权设备审批） |
| **Android 移动端深度集成** | 仅普通网页适配 | 缺少 PWA（`manifest.json` + Service Worker）与 **Web Share Target**（安装到桌面后，可在微信/相册/浏览器系统「分享」菜单里直接选中本工具发送文件） |
| **数据备份与定时维护** | 手动触发清理 | 缺少启动时孤儿文件扫描、可选的后端定时自动清理/回收站、一键导出聊天记录备份 |

---

## 三、后续可优化开发建议（推荐路线图）

### 阶段一（P0）：公网部署前加固（投入小、收益最高）
1. **安全补洞**：SSE 连接纳入公钥吊销实时踢断；增加内存级 IP 限流（`/api/auth/*`）；增加 `Origin` 同源校验与安全头；`Content-Length` 预检 + 可选磁盘总容量硬上限。
2. **上传体验修复**：改为逐个移除成功文件（失败保留在队列可重试），用 `XMLHttpRequest` 提供真实上传进度条与取消按钮；服务端启动时自动扫描并清理 `uploads/` 孤儿文件。
3. **补齐部署与测试**：新增 `Dockerfile` / `docker-compose.yml` / Nginx & Caddy 配置示例，并将测试固化进 `tests/` + `pnpm test`。

### 阶段二（P1）：把「跨设备传文件」做到比微信更顺手
4. **PWA + Android Web Share Target**：加个极简 PWA 清单与分享接收路由，手机上点任意图片/PDF/链接「分享 → 文件传输助手」直接发到电脑，彻底省去切浏览器找文件的步骤。
5. **已授权设备扫码审批新设备**：Android 首次打开生成密钥对并展示含公钥的二维码（或 6 位确认码），已登录的 PC 端扫码/确认后由服务端自动追加到 `authorized_keys`——手机接入零命令行操作，安全性不降级。
6. **消息检索、筛选与分页**：顶部增加搜索框（搜文本与文件名）与快速筛选标签（全部 / 图片 / 文件 / 链接）；后端改为分页拉取（必要时从 `messages.json` 迁移到 Node 22 内置 `node:sqlite`，依然保持**零第三方依赖**）。
7. **媒体与文件体验**：后端支持 `Range` 断点续传与音视频拖动；前端增加图片灯箱、自动增高输入框、深色模式切换、定时过期重算（带服务端时钟校准）以及删除撤销/回收站。

### 阶段三（P2）：进阶能力（按个人需求选做）
8. **复用 SSH 密钥的命令行 CLI（`wfh send` / `wfh pull`）**：在电脑终端直接用本机 `~/.ssh/id_ed25519` 签名认证，一行命令 `wfh send ./app.apk` 推送到手机，或 `cat log.txt | wfh send` 推送文本。
9. **临时只读分享外链**：针对某个文件生成带过期时间或提取码的公开下载短链，方便临时发给他人而不用给对方开公钥权限。
10. **可选端到端加密（E2EE）与多空间隔离**：基于用户口令/主密钥在前端加密文本与文件再上传（服务端零知识）；或按公钥分组实现多用户独立空间。

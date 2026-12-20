# AGENTS.md — 开发约定（纯 Web 临时聊天室）

> 本文件是 AI 与人类开发者的第一入口，先读这里再看其他文档。

## 一、沟通要求
- **永远使用中文**回复，思考过程也用中文。
- 写代码前先给「改动前总结」，写完后给「改动后总结」。
- 不确定的需求先提问确认，不要自行假设。
- 每步代码都要写中文注释，说明**实现了什么**和**为什么这样实现**。

## 二、项目现状（2026-12-20 起）
彻底放弃 Flutter 多端路线，改为**纯 Web 临时聊天室**：

```
web/       零构建静态前端（原生 ES Module + CSS），Nginx 直接托管
server/    Node 22 单进程后端（唯一依赖 ws）：上传 / 媒体 / WS / 语音中转 / TTL 清理
```

- 已删除：Flutter 客户端、旧 Fastify 服务、MySQL、APK/安装包、旧 workflow。
- 线上部署路径：
  - 静态页面：`/opt/1panel/www/sites/chat.lkz.pub/index/web`
  - 后端：`/opt/chat-web`（systemd `chat-web.service`，监听 `127.0.0.1:8787`）
  - 数据：`/opt/chat-web/data`（房间 JSON + 附件文件，7 天自动清理）
  - 反代：`/opt/1panel/www/sites/chat.lkz.pub/proxy/api.conf`（`/api` 与 `/ws`）

## 三、核心约定
- 路由：`/<房间号>` 直接进入房间（如 `/1`）；`/` 为输入房间号页。
- 无账号系统：设备 id 由 `localStorage` 随机生成并持久化。
- 不引入数据库；运行时数据是 JSON + 原始文件，所有写入原子化（`.tmp` + rename）。
- 语音通话使用 WS 中转 IMA ADPCM（16kHz，20ms/帧），不依赖 WebRTC/TURN。
- 上传直接发原始二进制，不用 multipart，避免额外依赖。
- 聊天记录与附件保留 7 天（`MESSAGE_TTL_DAYS`），到期完整删除，不留磁盘残留。
- 每步修改后，后端需同步到 `/opt/chat-web` 并 `systemctl restart chat-web`；
  前端 `web/` 由 Nginx 直接读取，改完立即生效（`Cache-Control: no-cache`）。

## 四、编译铁律
- **服务器（2C1.8G）绝不做任何编译**，后端无构建步骤（纯 JS ESM），
  前端零构建；测试在 GitHub Actions 上跑。

## 五、安全铁律
- 密钥只放环境变量 / `.env`，绝不写进代码。
- 所有客户端输入在服务端校验（房间号、设备 id、类型白名单、魔数、大小、长度）。
- 媒体响应带 `X-Content-Type-Options: nosniff`；仅图片/视频/语音允许内联，
  其它文件强制 `Content-Disposition: attachment`；禁止 SVG 内联（防 XSS）。

## 六、SSH
- 服务器已配置免密，不需要输入密码。
- 如发现未免密，明确提示用户添加，**不要尝试输入明文密码**（会被拦截导致对话中断）。

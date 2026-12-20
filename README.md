# 临时聊天室（纯 Web）

基于浏览器的临时聊天室：打开 `https://chat.lkz.pub/<房间号>` 即可进入相应房间，
无需注册登录，设备自动生成随机 ID；聊天记录与文件 7 天后自动彻底删除。

## 目录结构

```
web/        纯静态前端（原生 ES Module + CSS，零构建）
server/     Node 22 单进程后端（仅依赖 ws）
```

## 功能

- 房间链接直达：`/1` → 房间 1；`/` → 输入房间号
- 文字 / 图片 / 视频 / 文件消息
- 微信风格界面；消息旁「复制 / 删除」（长按、右键、⋯ 均可）
- 按住说话发送语音消息（带已听 / 未听提示）
- 房间级多人语音通话（WebSocket 中转 ADPCM 音频，无需 TURN）
- 手机 / 平板 / PC 全屏适配，深色模式跟随系统
- 7 天自动清理过期消息与文件，不残留磁盘

## 本地运行

```bash
cd server
npm install
npm start          # 默认 http://127.0.0.1:8787，可用 PORT/DATA_DIR 覆盖
npm test           # 单元测试 + 端到端测试
```

前端由 Nginx（或任意静态服务器）托管 `web/` 目录，`/api` 与 `/ws` 反代到
`127.0.0.1:8787`。线上配置见 `/opt/1panel/www/sites/chat.lkz.pub/`。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `DATA_DIR` | `/opt/chat-web/data` | 房间 JSON 与附件目录 |
| `MESSAGE_TTL_DAYS` | `7` | 聊天记录与附件保留天数 |
| `MAX_UPLOAD_MB` | `100` | 单文件上传上限 |
| `MAX_VOICE` | `8` | 单房间同时语音人数上限 |
| `MAX_ROOM_MESSAGES` | `3000` | 单房间最多保留消息条数 |
| `SWEEP_INTERVAL_SECONDS` | `600` | 后台清理间隔 |

## 手机后台语音说明

通话期间客户端会循环播放一段几乎无声的 WAV 并声明 `play-and-record`
音频会话，尽量让 iOS Safari / 鸿蒙浏览器 / 微信内置浏览器在切后台或锁屏时
继续运行；但浏览器没有原生推送/前台服务权限，系统强制杀进程或部分容器
（如鸿蒙纯血系统的安卓兼容容器）仍会中断，这是 Web 的固有限制。

## 部署

- 静态页面：`/opt/1panel/www/sites/chat.lkz.pub/index/web`（Nginx 直接读取）
- 后端：`/opt/chat-web` + systemd `chat-web.service`
- 更新后端：`rsync -a --exclude node_modules --exclude test server/ /opt/chat-web/ && systemctl restart chat-web`
- 更新前端：直接改仓库 `web/` 即生效（Nginx 配置了 `Cache-Control: no-cache`）

# Pulse · 网络测速与宽带遥测

轻量、自托管、**零运行时外部依赖**的网络测速与宽带巡检工具，基于 `Node.js >= 22.13` + `TypeScript` + 内置 `node:sqlite` + 原生 ES Modules 构建。

## 核心特性

1. **到家测速（客户端 ↔ 自托管主机，公开免登录）**
   - 20 次空载延迟采样（P50 中位数、P90、抖动）
   - 多并发下行 / 上行测速（轻量 4 流 / 标准 6 流 / 满载 8 流）
   - 满载延迟与 **Bufferbloat（A+ ~ F）评级徽章**
   - 预生成不可压缩随机字节块下行 + 流式丢弃上行，不失真、内存占用恒定
   - 240° 精密弧形仪表盘 + 实时平滑 SVG 双曲线波形图
   - 一键导出 **2x 高清 PNG 成绩单卡片** 与 JSON 数据
2. **宽带外网测速与定时巡检（主机 ↔ 互联网）**
   - **强制直连绕过本机代理**：清空 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 并使用原生 `node:http`/`node:https` 直连 `Agent`，测出真实家宽性能
   - **多引擎自动适配**：自动探测本机官方 Ookla `speedtest` CLI（装上即自动解锁国内三大运营商千兆节点），否则无缝使用内置直连 HTTP 引擎（Cloudflare 或界面可配自定义国内测速源）
   - **国内 / 海外多目标延迟矩阵**：同步探测百度、阿里云、腾讯云、Cloudflare、GitHub，一眼区分家宽抖动与出海链路慢
   - **SQLite 趋势看板**：默认每 2 小时精简巡检（检测到手动「到家测速」时自动避让），支持 24h / 7d / 30d / 全部趋势图、签约基准阈值虚线及掉速异常标红
3. **安全与运维友好**
   - 首页「到家测速」与历史趋势看板公开只读
   - 手动触发外网测速、刷新延迟、修改配置与删除记录受可选 `ADMIN_PASSWORD` 保护（`timingSafeEqual` + `HttpOnly; SameSite=Lax` 会话 Cookie）；未配置口令时仅允许本机回环执行管理操作
   - 内置 `deploy/nginx.conf.example` 反代模板（含 `proxy_buffering off` / `proxy_request_buffering off` / `gzip off`）

## 快速启动

```bash
pnpm install
pnpm run typecheck
pnpm run build
pnpm start
```

默认监听 `http://127.0.0.1:3040`。

## 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `3040` | 监听端口 |
| `PULSE_DB_PATH` | `./data/pulse.db` | SQLite 数据库路径（支持 `:memory:`） |
| `ADMIN_PASSWORD` | 空 | 管理口令（未设置时仅允许本机回环管理） |
| `SPEEDTEST_CLI_PATH` | 空 | 可选指定官方 Ookla `speedtest` CLI 路径 |
| `TRUST_PROXY` | `false` | 是否无条件信任反向代理头（当来自回环时默认自动信任） |
| `NODE_LABEL` | 主机名 | 前端展示的测速节点名称 |
| `MAX_UPLOAD_CHUNK_BYTES` | `33554432` | 单次上行分片上限（默认 32 MiB） |

## 可选：安装官方 Ookla Speedtest CLI

安装官方 [Ookla Speedtest CLI](https://www.speedtest.net/apps/cli) 后重启 `pulse`（或将其路径写入 `SPEEDTEST_CLI_PATH`），即可在「宽带巡检」中自动切换至运营商本地节点，获得千兆宽带最高精度。

## Nginx 反向代理要求

测速接口**必须关闭缓冲与压缩**，详见 [deploy/nginx.conf.example](deploy/nginx.conf.example)：

- `proxy_buffering off;`
- `proxy_request_buffering off;`
- `gzip off;`（针对 `/api/speedtest/`）
- `client_max_body_size 32M;`

## 开发与测试

```bash
pnpm run typecheck
pnpm test
```

## License

MIT

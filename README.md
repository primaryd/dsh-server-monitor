# dsh-server-monitor

DSH Web 的服务器状态监控插件：在会话标题栏显示 CPU / 内存 / 磁盘摘要，点开面板查看 CPU 每核占用、内存 / Swap / 磁盘、负载、实时网速、运行时间、Top 3 进程和关键服务状态。

## 数据采集工作流（重要）

**采集数据不在 DSH 的主线程里跑，而是放在一个独立的 Worker Thread（工作线程）里。**

准确地说，采集器是 `node:worker_threads` 的 **Worker 线程**，属于 `dsh-web` 进程内部的独立线程（同一个 PID），**不是独立进程**。这样设计是为了避免同步 `/proc` 读取和 `systemctl` / `who` 调用阻塞 DSH 的事件循环。采集线程内部还会用 `execFile` 启动 `who`、`systemctl is-active` 等短命子进程，但监控采集线程本身始终只有一个，也就是同一个 Worker。

### 组件

| 文件 | 运行位置 | 职责 |
| --- | --- | --- |
| `client.js` | 浏览器 | 标题栏状态 chip + 弹出面板。每 1 秒 `GET /api/server-monitor/status` 拉取一次缓存快照；页面隐藏时暂停；手动点刷新时带 `?refresh=1`；还负责趋势线本地 24 秒滑动历史。 |
| `index.js` | DSH 主线程 | 注册 `/api/server-monitor/status` 路由；维护当前最新快照 `latest`；按 `refreshMs` 节流后向 Worker 发送刷新请求；Worker 退出后 5 秒自动重启；启动阶段首个快照未到时最多等 8 秒。 |
| `collect-worker.js` | Worker 线程 | 接收 `{ type: 'refresh' }`；同一时间只跑一次采集（单飞）；调用 `collect()` 后把 `{ type: 'snapshot', data }` 发回主线程；异常时发送 `{ type: 'error', error }`。 |
| `collect()`（`index.js`） | Worker 线程 | 实际采集函数：读 `/proc/stat`、`/proc/meminfo`、`/proc/loadavg`、`/proc/net/dev`、`/proc/mounts`（配 `statfsSync` 取磁盘用量）、`/proc` 进程信息等，并执行 `who`、`systemctl is-active`；读取关键服务 cgroup 的匿名内存（`memory.stat` 的 `anon + shmem`，不含文件缓存）。 |

### 一次刷新的数据流

```
浏览器 client.js（每 1s）
        │ GET /api/server-monitor/status
        ▼
DSH 主线程 index.js 路由
        │ ① 立即用 latest 缓存快照应答（正常请求不等待采集）
        │ ② 若快照过期 / 带 ?refresh=1，则 worker.postMessage({type:'refresh'})
        ▼
Worker 线程 collect-worker.js
        │ 单飞执行 collect()
        │ 同步 /proc 扫描 + execFile('who') + execFile('systemctl', ...)
        ▼
postMessage({ type:'snapshot', data })
        ▼
主线程更新 latest → 下一次轮询直接返回新快照
```

要点：

- 浏览器轮询**从不直接触发阻塞式采集**；正常路径只是读取主线程缓存。
- 采集集中在 Worker 中执行，`/proc` 同步扫描和 `who` / `systemctl` 子进程不会卡住 DSH 主事件循环。
- 两个本地缓存进一步降低采集频率：`who` 结果缓存 30 秒，`systemctl is-active` 状态缓存 5 秒；CPU 采样首次需要等 400ms 取两次差值。
- UI 默认每秒拉取一次，默认最小刷新间隔 `refreshMs = 1000`（可配置范围 500–60000ms）。手动刷新使用 `?refresh=1` 强制请求 Worker 采集。
- Worker 崩溃或被回收时，主线程会在 5 秒后自动重建；插件 dispose 时向 Worker 发送 `stop` 并调用 `terminate()`。

## 返回的数据结构

`GET /api/server-monitor/status` 返回 JSON 快照，主要字段：

- `ok`、`at`、`host`、`os`、`uptime`
- `cpu`：总占用、每核占用、核心数/频率
- `memory`、`swap`、`disks`
- `load`：1 / 5 / 15 分钟负载
- `network`：接收/发送速率（`rxPerSec` / `txPerSec`）与自开机以来累计流量（`rxBytes` / `txBytes`，不含回环接口）
- `processes`：进程总数
- `users`：登录用户
- `services`：关键服务状态 `{ name, active, memory }`；`memory` 为该服务 cgroup 的匿名内存（`anon + shmem`，单位字节，不含可回收的文件缓存）
- `watchedProcesses`、`topProcesses`：常驻进程与按 CPU 排序的 Top 3

## 配置

在 DSH profile 的插件配置（`cordis.patch.yml` 的 `server-monitor` 条目）中可选：

```yaml
- id: server-monitor
  config:
    # 采集后缓存的最短刷新间隔（毫秒），范围 500–60000，默认 1000
    refreshMs: 1000
    # 监测的关键服务（systemd unit 名，不含 .service），默认如下
    services:
      - nginx
      - mysql
      - fail2ban
      - teamspeak3
    # 额外关注的非 systemd 常驻进程，按 argv 匹配
    processes:
      - name: opencode serve
        match: ['opencode', 'serve']
      - name: ProjectZomboid
        match: ['ProjectZomboid64']
```

（服务名请按实际机器填写，以真实 systemd unit 名为准。）

## 安装

1. 解压到插件目录（如 `/root/DSH/plugins/dsh-server-monitor`）。
2. 确保 DSH profile 的 `cordis.patch.yml` 中已有对应插件条目。
3. 重启 `dsh-web` 后生效；再次修改 `client.js` 时 DSH 的 client 热更新可直接生效。

## 版本

- `1.0.1`：补充本 README，明确 Worker 线程采集工作流；沿用 1.0.0 的线程化采集实现。

/**
 * Server monitor — Host half.
 *
 * Registers a read-only fetch route at /api/server-monitor/status that returns
 * the machine's live CPU / memory / disk / load / uptime / network figures.
 * The blocking parts (`who`, `systemctl`, /proc scans) run in a worker thread
 * (collect-worker.js), so the main DSH event loop only answers from a cached
 * snapshot and never waits for data collection.
 */
import { readFileSync, statfsSync, readdirSync } from 'node:fs'
import { cpus, totalmem, freemem, uptime, platform, arch, hostname, networkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { Worker } from 'node:worker_threads'

const execFileAsync = promisify(execFile)

const CPU_SAMPLE_MS = 400
const USERS_CACHE_MS = 30000
const SERVICES_CACHE_MS = 5000
const DEFAULT_REFRESH_MS = 1000
let cpuCache = null        // { at, idle, total, cores }
let perCorePercent = []    // [{ index, percent }]
let cpuPercent = 0
let netCache = null        // { at, rx, tx } for rate calculation
let usersCache = null      // { at, data } for `who` throttling
let servicesCache = null   // { at, key, data } for `systemctl` throttling
let procCpuCache = new Map() // pid -> { at, ticks } for per-process CPU%

// Services to watch; overridable via the plugin row's config.services.
const DEFAULT_SERVICES = ['nginx', 'mysql', 'fail2ban', 'teamspeak3']
let watchedServices = DEFAULT_SERVICES

// Long-running processes that are NOT systemd units (spawned as children of
// another service, e.g. `opencode serve` under dsh web). Matched on argv
// boundaries so a shell command merely mentioning the string cannot match.
const DEFAULT_PROCESSES = [
  { name: 'opencode serve', match: ['opencode', 'serve'] },
  { name: 'ProjectZomboid', match: ['ProjectZomboid64'] },
]
let watchedProcesses = DEFAULT_PROCESSES
const CLK_TCK = 100   // USER_HZ; standard 100 on Linux

function readProcLines(path) {
  try { return readFileSync(path, 'utf8').trim().split('\n') } catch { return [] }
}

function parseCpuTimes(fields) {
  if (!fields || fields.length < 5) return null
  const total = fields.reduce((a, b) => a + b, 0)
  const idle = fields[3] + (fields[4] || 0)   // idle + iowait
  return { idle, total }
}

function sampleCpuTimes() {
  const all = { idle: 0, total: 0 }
  const cores = []
  for (const line of readProcLines('/proc/stat')) {
    const match = line.match(/^cpu(\d+)\s+(.*)$/)
    if (match) {
      const fields = match[2].trim().split(/\s+/).map(Number)
      const parsed = parseCpuTimes(fields)
      if (parsed) cores.push({ index: Number(match[1]), idle: parsed.idle, total: parsed.total })
      continue
    }
    if (!line.startsWith('cpu ')) continue
    const parsed = parseCpuTimes(line.trim().split(/\s+/).slice(1).map(Number))
    if (parsed) { all.idle = parsed.idle; all.total = parsed.total }
  }
  cores.sort((a, b) => a.index - b.index)
  return { idle: all.idle, total: all.total, cores }
}

function cpuPercentBetween(prev, next) {
  const dTotal = next.total - prev.total
  const dIdle = next.idle - prev.idle
  if (!(dTotal > 0)) return null
  return Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100))
}

function readCpuSpeedMhz() {
  for (const line of readProcLines('/proc/cpuinfo')) {
    const m = line.match(/^cpu MHz\s*:\s*([0-9.]+)/)
    if (m) {
      const v = Number(m[1])
      if (Number.isFinite(v) && v > 0) return Math.round(v)
    }
  }
  return 0
}

async function readCpu() {
  const now = Date.now()
  const current = sampleCpuTimes()
  const previous = cpuCache
  let later = current
  if (!previous) {
    // First collect: take a short second sample so the snapshot has real
    // values instead of 0%. Runs inside the worker, never on the main thread.
    await new Promise((resolve) => setTimeout(resolve, CPU_SAMPLE_MS))
    later = sampleCpuTimes()
  }
  const base = previous || current
  const overall = cpuPercentBetween(base, later)
  if (overall !== null) cpuPercent = overall

  // Per-core usage over the same interval. Cores whose counters did not move
  // (offline/hot-unplugged) keep their previous reading.
  const prevCore = new Map((previous && previous.cores ? previous.cores : []).map((c) => [c.index, c]))
  const prevPct = new Map(perCorePercent.map((c) => [c.index, c.percent]))
  const perCore = later.cores.map((core, i) => {
    const from = prevCore.get(core.index) || (previous ? null : current.cores.find((c) => c.index === core.index)) || base.cores[i]
    let p = null
    if (from) p = cpuPercentBetween(from, core)
    if (p === null) p = prevPct.has(core.index) ? prevPct.get(core.index) : 0
    return { index: core.index, percent: Math.round(p * 10) / 10 }
  })
  perCorePercent = perCore
  cpuCache = { at: now, idle: later.idle, total: later.total, cores: later.cores }

  const info = cpus()
  const speedMhz = readCpuSpeedMhz() || (info[0] && Number(info[0].speed)) || 0
  return {
    percent: Math.round(cpuPercent * 10) / 10,
    cores: info.length,
    model: (info[0] && info[0].model) || 'unknown',
    speedMhz,
    perCore,
  }
}

function readMemory() {
  const total = totalmem()
  const free = freemem()
  // /proc/meminfo gives a more accurate "available" figure than os.freemem()
  let available = free
  for (const line of readProcLines('/proc/meminfo')) {
    if (line.startsWith('MemAvailable:')) {
      const kb = Number(line.split(/\s+/)[1])
      if (Number.isFinite(kb)) available = kb * 1024
      break
    }
  }
  const used = Math.max(0, total - available)
  return {
    total,
    used,
    free: available,
    percent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0,
  }
}

function readSwap() {
  let total = 0
  let free = 0
  for (const line of readProcLines('/proc/meminfo')) {
    if (line.startsWith('SwapTotal:')) {
      const kb = Number(line.split(/\s+/)[1])
      if (Number.isFinite(kb)) total = kb * 1024
    } else if (line.startsWith('SwapFree:')) {
      const kb = Number(line.split(/\s+/)[1])
      if (Number.isFinite(kb)) free = kb * 1024
    }
  }
  const used = Math.max(0, total - free)
  return {
    total,
    used,
    free,
    percent: total > 0 ? Math.round((used / total) * 1000) / 10 : 0,
    enabled: total > 0,
  }
}

function readDisks() {
  const out = []
  const seen = new Set()
  try {
    for (const line of readProcLines('/proc/mounts')) {
      const parts = line.split(/\s+/)
      const device = parts[0]
      const mount = parts[1]
      const fs = parts[2]
      if (!device || !mount || seen.has(mount)) continue
      // Only real block devices with writable filesystems; skip snap/loop
      // squashfs images, tmpfs, cgroup and other virtual mounts.
      if (!/^\/dev\/(sd|hd|vd|nvme|xvd|mmcblk)/.test(device)) continue
      if (!['ext4', 'ext3', 'xfs', 'btrfs', 'f2fs', 'zfs', 'overlay'].includes(fs)) continue
      if (/^(proc|sys|dev|run|snap)$/.test(mount.slice(1)) || mount.startsWith('/snap/')) continue
      seen.add(mount)
      try {
        const s = statfsSync(mount)
        const total = s.blocks * s.bsize
        const free = s.bavail * s.bsize
        const used = total - free
        if (total <= 0) continue
        out.push({
          device,
          mount,
          fs,
          total,
          used,
          free,
          percent: Math.round((used / total) * 1000) / 10,
        })
      } catch { /* unreadable mount – skip */ }
    }
  } catch { /* no /proc/mounts – skip */ }
  if (out.length === 0) {
    try {
      const s = statfsSync('/')
      const total = s.blocks * s.bsize
      const free = s.bavail * s.bsize
      out.push({ device: 'root', mount: '/', fs: 'unknown', total, used: total - free, free, percent: total > 0 ? Math.round(((total - free) / total) * 1000) / 10 : 0 })
    } catch { /* ignore */ }
  }
  // Show root and the largest few mounts, keep payload small.
  out.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : b.total - a.total))
  return out.slice(0, 5)
}

function readLoad() {
  try {
    const line = readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/)
    return { one: Number(line[0]) || 0, five: Number(line[1]) || 0, fifteen: Number(line[2]) || 0 }
  } catch {
    return { one: 0, five: 0, fifteen: 0 }
  }
}

function readNetwork() {
  let rx = 0
  let tx = 0
  try {
    for (const line of readProcLines('/proc/net/dev')) {
      const m = line.match(/^\s*(\S+):\s*(\d+)\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+\d+\s+(\d+)/)
      if (!m) continue
      const iface = m[1]
      if (iface === 'lo') continue
      rx += Number(m[2]) || 0
      tx += Number(m[3]) || 0
    }
  } catch { /* ignore */ }

  // Derive per-second rates from the previous sample.
  const now = Date.now()
  let rxPerSec = null
  let txPerSec = null
  if (netCache && now > netCache.at && (rx >= netCache.rx || tx >= netCache.tx)) {
    const dt = (now - netCache.at) / 1000
    rxPerSec = Math.max(0, (rx - netCache.rx) / dt)
    txPerSec = Math.max(0, (tx - netCache.tx) / dt)
  }
  netCache = { at: now, rx, tx }
  return { rxBytes: rx, txBytes: tx, rxPerSec, txPerSec }
}

function readProcessCount() {
  let count = 0
  try {
    for (const name of readdirSync('/proc')) {
      if (/^\d+$/.test(name)) count++
    }
  } catch { /* ignore */ }
  let maxThreads = null
  try {
    maxThreads = Number(readFileSync('/proc/sys/kernel/threads-max', 'utf8').trim()) || null
  } catch { /* ignore */ }
  return { count, maxThreads }
}

async function readUsers() {
  const now = Date.now()
  if (usersCache && now - usersCache.at < USERS_CACHE_MS) return usersCache.data
  try {
    const { stdout } = await execFileAsync('who', [], { timeout: 2000, encoding: 'utf8' })
    const lines = stdout.trim().split('\n').filter(Boolean)
    const unique = new Set(lines.map((l) => l.split(/\s+/)[0]))
    const data = { sessions: lines.length, users: unique.size }
    usersCache = { at: now, data }
    return data
  } catch {
    return { sessions: null, users: null }
  }
}

async function readServiceStates(names) {
  if (!Array.isArray(names) || names.length === 0) return []
  const cacheKey = names.join('\u0000')
  const now = Date.now()
  if (servicesCache && servicesCache.key === cacheKey && now - servicesCache.at < SERVICES_CACHE_MS) {
    return servicesCache.data
  }
  const remember = (data) => {
    servicesCache = { at: Date.now(), key: cacheKey, data }
    return data
  }
  const fromOutput = (out) => {
    const lines = String(out || '').trim().split('\n').map((l) => l.trim())
    if (lines.length !== names.length) return null
    return names.map((name, i) => {
      const state = lines[i] || 'unknown'
      return { name, active: state === 'active', state }
    })
  }
  // One systemctl process for all units instead of one per unit.
  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', ...names], {
      timeout: 5000, encoding: 'utf8',
    })
    const parsed = fromOutput(stdout)
    if (parsed) return remember(parsed)
  } catch (e) {
    // systemctl returns exit 3 when at least one unit is inactive/failed; the
    // stdout still carries one state line per unit.
    const parsed = fromOutput(e && e.stdout)
    if (parsed) return remember(parsed)
  }
  // Fallback: check units individually if the combined output is unexpected.
  const results = await Promise.all(names.map(async (name) => {
    try {
      const { stdout } = await execFileAsync('systemctl', ['is-active', name], {
        timeout: 2500, encoding: 'utf8',
      })
      const state = stdout.trim().split('\n')[0] || 'unknown'
      return { name, active: state === 'active', state }
    } catch (e) {
      const state = (e.stdout && String(e.stdout).trim().split('\n')[0]) || 'unknown'
      return { name, active: state === 'active', state }
    }
  }))
  return remember(results)
}

function readServiceMemory(name) {
  const directories = [
    `/sys/fs/cgroup/system.slice/${name}.service`,
    `/sys/fs/cgroup/memory/system.slice/${name}.service`,
  ]
  // cgroup v2 memory.current includes reclaimable page cache. A service that
  // reads lots of files (dsh-web) can therefore look several GB larger than
  // its actual process footprint. Use anonymous + shared memory from
  // memory.stat instead, which excludes the file cache.
  for (const directory of directories) {
    try {
      const fields = new Map()
      for (const line of readFileSync(`${directory}/memory.stat`, 'utf8').split('\n')) {
        const space = line.indexOf(' ')
        if (space > 0) fields.set(line.slice(0, space), Number(line.slice(space + 1)))
      }
      // v2: anon + shmem; v1: total_rss + total_shmem.
      const anon = fields.get('anon') ?? fields.get('total_rss') ?? fields.get('rss')
      const shmem = fields.get('shmem') ?? fields.get('total_shmem') ?? 0
      if (Number.isFinite(anon)) {
        return Math.max(0, anon + (Number.isFinite(shmem) ? shmem : 0))
      }
    } catch { /* try next cgroup layout */ }
  }
  // Last-resort fallback for unusual cgroup layouts. This may include the
  // file cache, but is still better than showing no memory at all.
  const candidates = [
    `/sys/fs/cgroup/system.slice/${name}.service/memory.current`,
    `/sys/fs/cgroup/system.slice/${name}.service/memory.usage_in_bytes`,
    `/sys/fs/cgroup/memory/system.slice/${name}.service/memory.usage_in_bytes`,
  ]
  for (const path of candidates) {
    try {
      const bytes = Number(readFileSync(path, 'utf8').trim())
      if (Number.isFinite(bytes) && bytes >= 0) return bytes
    } catch { /* try next cgroup layout */ }
  }
  return null
}

async function readServices(names) {
  const states = await readServiceStates(names)
  return states.map((state) => ({ ...state, memory: readServiceMemory(state.name) }))
}

/**
 * Watch non-systemd processes by scanning /proc.
 *
 * Matching is done on argv boundaries: every string in `match` must equal one
 * whole argv element. A shell command that merely mentions "opencode serve" in
 * its argument text therefore cannot produce a false positive.
 */
function scanProcesses() {
  const uptimeSec = parseFloat(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) || 0
  let entries = []
  try { entries = readdirSync('/proc').filter((n) => /^\d+$/.test(n)) } catch { /* ignore */ }

  // Collect argv + stat for every visible PID once. Both the watched-process
  // matcher and the Top 3 CPU list run against this same snapshot.
  const snapshot = []
  for (const pid of entries) {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
      if (argv.length === 0) continue   // kernel threads / zombies
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const open = stat.indexOf('(')
      if (close < 0) continue
      const comm = open >= 0 && close > open ? stat.slice(open + 1, close) : ''
      const fields = stat.slice(close + 2).split(' ')
      snapshot.push({
        pid: Number(pid),
        argv,
        comm,
        rssPages: Number(fields[21]) || 0,
        startTicks: Number(fields[19]) || 0,
        state: fields[0] || '',
        cpuTicks: (Number(fields[11]) || 0) + (Number(fields[12]) || 0),
      })
    } catch { /* process vanished between readdir and read */ }
  }
  return { snapshot, uptimeSec }
}

function processBase(s) {
  return s.slice(s.lastIndexOf('/') + 1)
}

function displayProcessName(p) {
  const argv = Array.isArray(p.argv) ? p.argv : []
  const exe = processBase(argv[0] || '')
  const comm = p.comm || exe || 'unknown'
  if (exe === 'node' || comm === 'node') {
    const args = argv.slice(1)
    const joined = args.join(' ')
    if (args.includes('web') && args.some((a) => a === 'dsh' || processBase(a) === 'dsh')) return 'node (dsh-web)'
    if (joined.includes('billion-context')) return 'node (billion-context)'
    if (joined.includes('/cards/server.cjs')) return 'node (cards)'
    if (joined.includes('/monopoly/server.cjs')) return 'node (monopoly)'
    if (joined.includes('/daifugo/server.cjs')) return 'node (daifugo)'
    return 'node'
  }
  if (comm.toLowerCase().startsWith('python') || exe.startsWith('python')) {
    const joined = argv.join(' ')
    if (joined.includes('fail2ban')) return 'python3 (fail2ban)'
    if (joined.includes('qqbot')) return 'python3 (qqbot)'
    if (joined.includes('meme-mcp')) return 'python3 (meme-mcp)'
    return comm || 'python3'
  }
  return comm || exe || 'unknown'
}

function readProcesses(specs, snapshot, uptimeSec) {
  return specs.map((spec) => {
    const want = spec.match
    // argv[0] usually carries a full path (`/usr/local/bin/opencode`), so compare
    // both the raw element and its basename against each wanted token.
    const base = processBase
    const hits = snapshot.filter((p) => want.every((w) => p.argv.some((a) => a === w || base(a) === w)))
    if (hits.length === 0) {
      return { name: spec.name, active: false, state: 'not running', count: 0 }
    }
    // Prefer the oldest instance — that is the long-lived supervisor candidate.
    hits.sort((a, b) => a.startTicks - b.startTicks)
    const main = hits[0]
    const ageSec = Math.max(0, Math.round(uptimeSec - main.startTicks / CLK_TCK))
    return {
      name: spec.name,
      active: true,
      state: `running · pid ${main.pid}`,
      count: hits.length,
      pid: main.pid,
      rss: main.rssPages * 4096,
      ageSec,
      ageText: formatUptime(ageSec),
    }
  })
}

function readTopProcesses(snapshot, uptimeSec, topN = 3) {
  const now = Date.now()
  const next = new Map()
  const rows = snapshot.map((p) => {
    let cpu = null
    const prev = procCpuCache.get(p.pid)
    if (prev && now > prev.at) {
      const dt = (now - prev.at) / 1000
      const dTicks = p.cpuTicks - prev.ticks
      if (dt > 0 && dTicks >= 0) cpu = (dTicks / CLK_TCK / dt) * 100
    }
    if (cpu === null) {
      // First sample for this PID: fall back to the lifetime average CPU%.
      const elapsed = Math.max(0.001, uptimeSec - p.startTicks / CLK_TCK)
      cpu = Math.max(0, Math.min(9999, (p.cpuTicks / CLK_TCK / elapsed) * 100))
    }
    next.set(p.pid, { ticks: p.cpuTicks, at: now })
    return {
      pid: p.pid,
      name: displayProcessName(p),
      cpu: Math.round((Number.isFinite(cpu) ? cpu : 0) * 10) / 10,
      rss: p.rssPages * 4096,
    }
  })
  procCpuCache = next
  rows.sort((a, b) => b.cpu - a.cpu || b.rss - a.rss)
  return rows.slice(0, topN)
}

function formatUptime(seconds) {
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export async function collect(serviceNames = watchedServices, processes = watchedProcesses) {
  const [cpu, memory, swap, disks, load, net, procs, users, services] = await Promise.all([
    readCpu(),
    Promise.resolve(readMemory()),
    Promise.resolve(readSwap()),
    Promise.resolve(readDisks()),
    Promise.resolve(readLoad()),
    Promise.resolve(readNetwork()),
    Promise.resolve(readProcessCount()),
    readUsers(),
    readServices(serviceNames),
  ])
  // Non-systemd processes are read synchronously from /proc; a failure here
  // must never take down the whole panel.
  let watched = []
  let topProcesses = []
  try {
    const scanned = scanProcesses()
    watched = readProcesses(processes, scanned.snapshot, scanned.uptimeSec)
    topProcesses = readTopProcesses(scanned.snapshot, scanned.uptimeSec, 3)
  } catch { watched = []; topProcesses = [] }
  return {
    ok: true,
    at: Date.now(),
    host: hostname(),
    os: `${platform()} ${arch()}`,
    uptime: formatUptime(uptime()),
    cpu,
    memory,
    swap,
    disks,
    load,
    network: net,
    processes: procs,
    users,
    services,
    watchedProcesses: watched,
    topProcesses,
  }
}

export function apply(ctx, config = {}) {
  // Allow the service list to be overridden without editing code:
  //   config: { services: ['nginx', 'mysql', ...] }
  if (Array.isArray(config.services) && config.services.length > 0) {
    watchedServices = config.services.filter((s) => typeof s === 'string' && /^[a-zA-Z0-9@._-]+$/.test(s)).slice(0, 12)
  }
  // Processes to watch, each { name, match: string[] }:
  //   config: { processes: [{ name: 'opencode serve', match: ['opencode', 'serve'] }] }
  if (Array.isArray(config.processes) && config.processes.length > 0) {
    const parsed = config.processes
      .filter((p) => p && typeof p.name === 'string' && Array.isArray(p.match) && p.match.length > 0)
      .filter((p) => p.match.every((m) => typeof m === 'string' && m.length > 0))
      .map((p) => ({ name: p.name, match: p.match }))
      .slice(0, 12)
    if (parsed.length > 0) watchedProcesses = parsed
  }

  // Minimum time between background refreshes (the UI polls every second).
  // Overridden via config.refreshMs (0.5–60 seconds).
  const refreshMs = Number.isFinite(config.refreshMs)
    ? Math.min(60000, Math.max(500, Math.round(config.refreshMs)))
    : DEFAULT_REFRESH_MS

  let worker = null
  let latest = null
  let latestAt = 0
  let lastError = null
  let lastRequestAt = 0
  let disposed = false
  let restartTimer = null
  const waiters = new Set()

  const settleWaiters = (error) => {
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      if (error) waiter.reject(error)
      else waiter.resolve(latest)
    }
    waiters.clear()
  }

  const requestRefresh = (force = false) => {
    if (disposed || !worker) return
    const now = Date.now()
    if (!force && now - lastRequestAt < Math.max(250, refreshMs - 200)) return
    lastRequestAt = now
    try { worker.postMessage({ type: 'refresh' }) } catch { /* exit handler restarts it */ }
  }

  const scheduleRestart = () => {
    if (disposed || restartTimer) return
    restartTimer = setTimeout(() => { restartTimer = null; startWorker() }, 5000)
    restartTimer.unref?.()
  }

  const startWorker = () => {
    if (disposed) return
    let w
    try {
      w = new Worker(new URL('./collect-worker.js', import.meta.url), {
        workerData: { services: watchedServices, processes: watchedProcesses },
      })
    } catch (e) {
      lastError = String(e && e.message || e)
      scheduleRestart()
      return
    }
    worker = w
    w.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'snapshot' && msg.data) {
        latest = msg.data
        latestAt = Date.now()
        lastError = null
        settleWaiters(null)
      } else if (msg.type === 'error') {
        lastError = String(msg.error || 'monitor worker error')
        if (!latest) settleWaiters(new Error(lastError))
      }
    })
    w.on('error', (err) => {
      lastError = String(err && err.message || err)
      if (!latest) settleWaiters(new Error(lastError))
    })
    w.on('exit', (code) => {
      if (worker === w) worker = null
      if (disposed) return
      if (code !== 0) lastError = `monitor worker exited (${code})`
      scheduleRestart()
    })
    // Warm the cache once at startup; later refreshes happen on demand when a
    // request finds the cached snapshot older than refreshMs.
    requestRefresh(true)
  }

  const waitForSnapshot = () => new Promise((resolve, reject) => {
    const waiter = { resolve, reject, timer: null }
    waiter.timer = setTimeout(() => {
      waiters.delete(waiter)
      reject(new Error(lastError || '监控数据尚未就绪'))
    }, 8000)
    waiters.add(waiter)
  })

  startWorker()

  // Prevent duplicate route registration if the plugin is re-applied in place.
  const disposeRoute = ctx.effect(() => {
    ctx.inject(['connection'], (inner) => {
      const dispose = inner.connection.fetch.register({
        path: '/api/server-monitor/status',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            let force = false
            try {
              const url = new URL(request.url)
              force = url.searchParams.get('refresh') === '1'
            } catch { /* request has no URL — treat as normal poll */ }
            requestRefresh(force)
            // Always answer from cache; waiting is only needed before the very
            // first snapshot arrives after startup.
            const data = latest || await waitForSnapshot()
            return new Response(JSON.stringify(data), {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          } catch (e) {
            return new Response(JSON.stringify({ ok: false, error: String(e && e.message || e) }), {
              status: 500,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            })
          }
        },
      })
      inner.effect(() => dispose, 'server-monitor: unregister route')
    })
  }, 'server-monitor: route')

  return () => {
    disposed = true
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
    const w = worker
    worker = null
    if (w) {
      try { w.postMessage({ type: 'stop' }) } catch { /* ignore */ }
      w.terminate().catch(() => {})
    }
    settleWaiters(new Error('server monitor disposed'))
    disposeRoute?.()
  }
}

/**
 * Server monitor — Client half.
 * Compact status chip in conversation.session.header.actions (session title bar).
 * Click to expand the Style A (tier 1) detail popover: CPU with per-core bars,
 * memory / swap / disk with sparklines, load, network, uptime, Top 3 processes
 * and key services. The popover is portaled to document.body because the title
 * bar clips overflow.
 */
window.__ModuleLoader__.load({
  id: 'dsh-server-monitor',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const portal = ReactDOM && ReactDOM.createPortal

    const PAL = {
      blue: '#3b6ef5',
      green: '#1faf6b',
      violet: '#7c5cfc',
      teal: '#0e9f9a',
      amber: '#d98a00',
      red: 'var(--dsw-alias-state-error-primary, #e5484d)',
    }

    const C = {
      ink: 'var(--dsw-alias-label-primary, #172033)',
      value: 'var(--dsw-alias-label-primary, #344054)',
      muted: 'var(--dsw-alias-label-secondary, #667085)',
      faint: 'var(--dsw-alias-label-tertiary, #98a2b3)',
      line: 'var(--dsw-alias-border-l2, #e6eaf0)',
      lineSoft: 'var(--dsw-alias-border-l1, #eef1f5)',
      lineStrong: 'var(--dsw-alias-border-l3, #cfd6e0)',
      block: 'var(--dsw-alias-bg-layer-2, #f8fafc)',
      blockLine: 'var(--dsw-alias-border-l1, #edf0f5)',
      track: 'var(--dsw-alias-bg-layer-3, #eef1f5)',
      card: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      shadow: 'var(--dsw-elevation-prominent, 0 18px 48px rgba(15, 23, 42, .15), 0 2px 8px rgba(15, 23, 42, .05))',
    }

    const HIST = 24
    const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
    const level = (v) => (v >= 90 ? 'bad' : v >= 80 ? 'warn' : '')
    const colorFor = (lv, base) => (lv === 'bad' ? PAL.red : lv === 'warn' ? PAL.amber : base)

    // 24-second client-side history, shared by every mounted panel instance.
    const history = { cpu: [], mem: [], swap: [], disk: [], net: [], netTx: [], ready: false }

    function rootDiskOf(d) {
      const disks = d && Array.isArray(d.disks) ? d.disks : []
      return disks.find((x) => x && x.mount === '/') || disks[0] || null
    }

    function swapOn(d) {
      const sw = d && d.swap
      return !!(sw && sw.enabled !== false && Number.isFinite(sw.total) && sw.total > 0)
    }

    function recordHistory(d) {
      if (!d) return
      const disk = rootDiskOf(d)
      const sw = d.swap || {}
      const values = {
        cpu: Number.isFinite(d.cpu && d.cpu.percent) ? d.cpu.percent : 0,
        mem: Number.isFinite(d.memory && d.memory.percent) ? d.memory.percent : 0,
        swap: swapOn(d) && Number.isFinite(sw.percent) ? sw.percent : 0,
        disk: disk && Number.isFinite(disk.percent) ? disk.percent : 0,
        net: Number.isFinite(d.network && d.network.rxPerSec) ? d.network.rxPerSec : 0,
        netTx: Number.isFinite(d.network && d.network.txPerSec) ? d.network.txPerSec : 0,
      }
      if (!history.ready) {
        for (const key of Object.keys(values)) history[key] = new Array(HIST).fill(values[key])
        history.ready = true
        return
      }
      for (const key of Object.keys(values)) {
        history[key].push(values[key])
        if (history[key].length > HIST) history[key].splice(0, history[key].length - HIST)
      }
    }

    function alertState(d) {
      if (!d) return false
      const cpu = d.cpu || {}
      const mem = d.memory || {}
      const disk = rootDiskOf(d)
      const values = [cpu.percent, mem.percent, disk && disk.percent, swapOn(d) ? (d.swap || {}).percent : 0]
      const cores = Array.isArray(cpu.perCore) ? cpu.perCore : []
      for (const core of cores) values.push(core && core.percent)
      return values.some((v) => Number.isFinite(v) && v >= 90)
    }

    function pct(n) {
      return Number.isFinite(n) ? `${Math.round(n)}%` : '—'
    }

    function gib(n, digits = 2) {
      if (!Number.isFinite(n) || n < 0) return '—'
      return (n / 1073741824).toFixed(digits)
    }

    function fmtMem(bytes) {
      if (!Number.isFinite(bytes) || bytes < 0) return '—'
      if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`
      return `${Math.round(bytes / 1048576)} MB`
    }

    function fmtBytes(n) {
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n < 1024) return `${Math.round(n)} B`
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`
      if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`
      if (n < 1099511627776) return `${(n / 1073741824).toFixed(2)} GB`
      return `${(n / 1099511627776).toFixed(2)} TB`
    }

    function fmtRate(n) {
      if (!Number.isFinite(n) || n < 0) return '—'
      if (n < 1024) return `${Math.round(n)} B/s`
      if (n < 1048576) return `${(n / 1024).toFixed(1)} KB/s`
      if (n < 1073741824) return `${(n / 1048576).toFixed(2)} MB/s`
      return `${(n / 1073741824).toFixed(2)} GB/s`
    }

    function fmtUptime(raw) {
      const s = String(raw || '').trim()
      let m = s.match(/^(\d+)d\s+(\d+)h$/)
      if (m) return `${m[1]} 天 ${m[2]} 小时`
      m = s.match(/^(\d+)h\s+(\d+)m$/)
      if (m) return `${m[1]} 小时 ${m[2]} 分钟`
      m = s.match(/^(\d+)m$/)
      if (m) return `${m[1]} 分钟`
      return s || '—'
    }

    function fmtTime(ts) {
      const d = new Date(ts)
      if (Number.isNaN(d.getTime())) return '—'
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    function fmtLoad(n) {
      return Number.isFinite(n) ? n.toFixed(2) : '—'
    }

    function Spark({ values, color, min, max, w = 44, height = 18 }) {
      const vals = Array.isArray(values) ? values.filter((v) => Number.isFinite(v)) : []
      if (vals.length < 2) return null
      let lo = Math.min.apply(null, vals)
      let hi = Math.max.apply(null, vals)
      if (Number.isFinite(min)) lo = Math.min(lo, min)
      if (Number.isFinite(max)) hi = Math.max(hi, max)
      const span = (hi - lo) || 1
      const n = vals.length
      const pts = vals.map((v, i) => [(i / (n - 1)) * 100, 28 - ((v - lo) / span) * 24 - 2])
      const line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ')
      const area = line + ' L100 30 L0 30 Z'
      return h('span', { style: { display: 'inline-block', lineHeight: 0, flexShrink: 0 } },
        h('svg', {
          width: w, height, viewBox: '0 0 100 30', preserveAspectRatio: 'none',
          style: { display: 'block', overflow: 'visible' }, 'aria-hidden': true,
        },
          h('path', { d: area, fill: color, opacity: 0.10 }),
          h('path', {
            d: line, fill: 'none', stroke: color, strokeWidth: 1.6, strokeLinecap: 'round',
            strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke',
          })))
    }

    function SparkDual({ a, b, colorA, colorB, w = 56, height = 16 }) {
      const va = Array.isArray(a) ? a : []
      const vb = Array.isArray(b) ? b : []
      if (va.length < 2) return null
      const all = va.concat(vb)
      const lo = Math.min.apply(null, all)
      const hi = Math.max.apply(null, all)
      const span = (hi - lo) || 1
      const n = va.length
      const toLine = (vals) => vals.map((v, i) =>
        (i ? 'L' : 'M') + ((i / (n - 1)) * 100).toFixed(1) + ' ' +
        (28 - ((v - lo) / span) * 24 - 2).toFixed(1)).join(' ')
      return h('span', { style: { display: 'inline-block', lineHeight: 0, flexShrink: 0 } },
        h('svg', {
          width: w, height, viewBox: '0 0 100 30', preserveAspectRatio: 'none',
          style: { display: 'block', overflow: 'visible' }, 'aria-hidden': true,
        },
          h('path', {
            d: toLine(va), fill: 'none', stroke: colorA, strokeWidth: 1.5,
            strokeLinecap: 'round', strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke',
          }),
          h('path', {
            d: toLine(vb), fill: 'none', stroke: colorB, strokeWidth: 1.5, opacity: 0.85,
            strokeLinecap: 'round', strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke',
          })))
    }

    function Bar({ value, color, height = 5, off = false }) {
      const v = clamp(Number(value) || 0, 0, 100)
      return h('div', {
        style: {
          height, borderRadius: 99, overflow: 'hidden', flex: 1, minWidth: 0,
          position: 'relative',
          background: off
            ? `repeating-linear-gradient(90deg, ${C.track} 0 6px, #fff 6px 9px)`
            : C.track,
        },
      },
        off ? null : h('div', {
          style: {
            width: `${v}%`, height: '100%', borderRadius: 99, background: color,
            transition: 'width .3s ease',
          },
        }),
        h('div', {
          'aria-hidden': true,
          style: {
            position: 'absolute', inset: 0, borderRadius: 99,
            border: `1px solid ${C.lineStrong}`, boxSizing: 'border-box',
            pointerEvents: 'none',
          },
        }))
    }

    function Dot({ color, size = 5 }) {
      return h('i', {
        style: {
          width: size, height: size, borderRadius: '50%', display: 'inline-block',
          flexShrink: 0, background: color,
        },
      })
    }

    function Metric({ label, value, sub, percent, baseColor, values, off = false }) {
      const lv = off ? '' : level(percent)
      const valueColor = off ? C.faint : colorFor(lv, C.ink)
      const barColor = colorFor(lv, baseColor)
      return h('div', { style: { minWidth: 0 } },
        h('div', { style: { fontSize: 10.5, color: C.muted, marginBottom: 3 } }, label),
        h('div', {
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
            gap: 4, minWidth: 0,
          },
        },
          h('div', {
            style: {
              fontSize: off ? 15 : 20, fontWeight: off ? 600 : 680, letterSpacing: '-.3px',
              lineHeight: 1.1, paddingTop: off ? 4 : 0, fontVariantNumeric: 'tabular-nums',
              color: valueColor, whiteSpace: 'nowrap',
            },
          }, value),
          off ? null : h(Spark, { values, color: barColor, min: 0, max: 100, w: 36, height: 15 })),
        h('div', {
          style: {
            fontSize: 9, color: C.faint, margin: '3px 0 7px', whiteSpace: 'nowrap',
            letterSpacing: '-.1px', fontVariantNumeric: 'tabular-nums',
          },
        }, sub),
        h(Bar, { value: off ? 0 : percent, color: barColor, height: 5, off }))
    }

    function kvRow(label, value, width) {
      return h('div', {
        style: {
          display: 'flex', justifyContent: 'space-between', alignItems: 'center',
          gap: 10, fontSize: 11, padding: '3px 0', width,
        },
      },
        h('span', { style: { color: C.muted } }, label),
        value)
    }

    function Panel() {
      const [open, setOpen] = useState(false)
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [pos, setPos] = useState({ left: 0, top: 0 })
      const btnRef = useRef(null)
      const popRef = useRef(null)
      const requestId = useRef(0)

      const load = useCallback(async (force = false, silent = false) => {
        const id = ++requestId.current
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 8000)
        if (!silent) setLoading(true)
        try {
          const r = await fetch(force ? '/api/server-monitor/status?refresh=1' : '/api/server-monitor/status', { signal: controller.signal })
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          const d = await r.json()
          if (id === requestId.current) {
            recordHistory(d)
            setData(d)
            setError('')
          }
        } catch (e) {
          if (id === requestId.current && e.name !== 'AbortError') setError(String(e && e.message || e))
        } finally {
          clearTimeout(timer)
          if (!silent && id === requestId.current) setLoading(false)
        }
      }, [])

      useEffect(() => {
        let interval = null
        const stop = () => {
          if (interval !== null) { clearInterval(interval); interval = null }
        }
        const start = () => {
          if (interval === null && !document.hidden) interval = setInterval(() => { load(false, true) }, 1000)
        }
        const onVisibility = () => {
          if (document.hidden) stop()
          else { load(); start() }
        }
        if (!document.hidden) { load(); start() }
        document.addEventListener('visibilitychange', onVisibility)
        return () => {
          requestId.current++
          stop()
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, [load])

      const rootDisk = rootDiskOf(data)
      const alert = alertState(data)
      const concise = data
        ? `CPU ${pct(data.cpu && data.cpu.percent)} · 内存 ${pct(data.memory && data.memory.percent)} · 磁盘 ${rootDisk ? pct(rootDisk.percent) : '—'}`
        : error ? '服务器状态：连接失败（点击重试）' : '服务器状态：加载中…'

      // Position the portaled popover from the button rect, flipping above/below
      // to stay inside the viewport. Uses the real popover height once mounted.
      useEffect(() => {
        if (!open || !btnRef.current) return
        const WIDTH = 380
        const place = () => {
          if (!btnRef.current) return
          const r = btnRef.current.getBoundingClientRect()
          const margin = 8
          const w = Math.min(WIDTH, window.innerWidth - margin * 2)
          const popH = popRef.current ? popRef.current.offsetHeight : 460
          const left = Math.min(Math.max(margin, r.left), Math.max(margin, window.innerWidth - w - margin))
          const spaceAbove = r.top - margin
          const spaceBelow = window.innerHeight - r.bottom - margin
          let top
          if (spaceBelow >= popH + 8 || spaceBelow >= spaceAbove) {
            top = Math.min(r.bottom + 8, window.innerHeight - popH - margin)
          } else {
            top = Math.max(margin, r.top - popH - 8)
          }
          setPos((prev) => {
            const next = { left: Math.round(left), top: Math.round(Math.max(margin, top)) }
            return prev.left === next.left && prev.top === next.top ? prev : next
          })
        }
        place()
        const frame = requestAnimationFrame(place)
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          cancelAnimationFrame(frame)
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open, data])

      // Dismiss on outside click / Escape.
      useEffect(() => {
        if (!open) return
        const onDown = (e) => {
          if (btnRef.current && btnRef.current.contains(e.target)) return
          if (popRef.current && popRef.current.contains(e.target)) return
          setOpen(false)
        }
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const renderBody = () => {
        const s = data
        const cpu = s.cpu || {}
        const mem = s.memory || {}
        const sw = s.swap || {}
        const net = s.network || {}
        const rxTotal = Number.isFinite(net.rxBytes) ? net.rxBytes : NaN
        const txTotal = Number.isFinite(net.txBytes) ? net.txBytes : NaN
        const totalTraffic = rxTotal + txTotal
        const load = s.load || {}
        const cores = Array.isArray(cpu.perCore) ? cpu.perCore : []
        const coreCount = Number.isFinite(cpu.cores) ? cpu.cores : cores.length
        const speedMhz = Number(cpu.speedMhz) || 0
        const cpuSub = `${coreCount || '—'} 核${speedMhz > 0 ? ` · ${(speedMhz / 1000).toFixed(2)} GHz` : ''}`
        const services = Array.isArray(s.services) ? s.services : []
        const top = Array.isArray(s.topProcesses)
          ? s.topProcesses.slice().sort((a, b) => (Number(b.cpu) || 0) - (Number(a.cpu) || 0)).slice(0, 3)
          : []
        const swOn = swapOn(s)

        const cpuLv = level(cpu.percent)
        const cpuColor = colorFor(cpuLv, PAL.blue)
        const memLv = level(mem.percent)
        const swLv = swOn ? level(sw.percent) : ''
        const diskPct = rootDisk ? rootDisk.percent : NaN
        const diskLv = level(diskPct)

        return h(React.Fragment, null,
          // CPU block: aggregate on the left, per-core bars on the right.
          h('div', {
            style: {
              display: 'grid', gridTemplateColumns: cores.length ? '112px 1fr' : '1fr', gap: 12,
              background: C.block, border: `1px solid ${C.blockLine}`, borderRadius: 11,
              padding: '11px 12px 10px', marginTop: 13,
            },
          },
            h('div', { style: { minWidth: 0 } },
              h('div', { style: { fontSize: 10.5, color: C.muted, marginBottom: 3 } }, 'CPU'),
              h('div', {
                style: {
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4,
                  minWidth: 0,
                },
              },
                h('div', {
                  style: {
                    fontSize: 23, fontWeight: 690, letterSpacing: '-.4px', lineHeight: 1.08,
                    fontVariantNumeric: 'tabular-nums', color: colorFor(cpuLv, C.ink),
                  },
                }, pct(cpu.percent)),
                h(Spark, { values: history.cpu, color: cpuColor, min: 0, max: 100, w: 44, height: 18 })),
              h('div', { style: { fontSize: 9.5, color: C.faint, margin: '3px 0 7px', whiteSpace: 'nowrap' } }, cpuSub),
              h(Bar, { value: cpu.percent, color: cpuColor })),
            cores.length
              ? h('div', {
                style: {
                  display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 11px',
                  alignContent: 'center', minWidth: 0,
                },
              }, cores.map((core, i) => {
                const cl = level(core && core.percent)
                return h('div', {
                  key: (core && core.index) ?? i,
                  title: `核心 C${(core && core.index) ?? i} · ${pct(core && core.percent)}`,
                  style: {
                    display: 'grid', gridTemplateColumns: '16px 1fr 25px', alignItems: 'center',
                    gap: 4, fontSize: 9.5, color: C.muted, minWidth: 0,
                  },
                },
                  h('span', { style: { letterSpacing: '.1px' } }, `C${(core && core.index) ?? i}`),
                  h(Bar, { value: core && core.percent, color: colorFor(cl, PAL.blue), height: 4 }),
                  h('span', {
                    style: {
                      textAlign: 'right', color: colorFor(cl, C.value), fontWeight: 550,
                      fontVariantNumeric: 'tabular-nums', fontSize: 9.5,
                    },
                  }, pct(core && core.percent)))
              }))
              : h('div', { style: { display: 'flex', alignItems: 'center', fontSize: 10, color: C.faint } }, '逐核数据暂不可用')),

          // Memory / Swap / Disk: three compact columns, each with a tiny trend.
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, marginTop: 13 } },
            h(Metric, {
              label: '内存', value: pct(mem.percent),
              sub: `${gib(mem.used)} / ${gib(mem.total)} GB`, percent: mem.percent,
              baseColor: PAL.green, values: history.mem,
            }),
            h(Metric, {
              label: 'Swap', value: swOn ? pct(sw.percent) : '未启用',
              sub: swOn ? `${gib(sw.used)} / ${gib(sw.total)} GB` : '0 / 0 GB',
              percent: sw.percent, baseColor: PAL.violet, values: history.swap, off: !swOn,
            }),
            h(Metric, {
              label: '磁盘', value: rootDisk ? pct(rootDisk.percent) : '—',
              sub: rootDisk ? `${gib(rootDisk.used, 1)} / ${gib(rootDisk.total, 1)} GB` : '—',
              percent: diskPct, baseColor: PAL.teal, values: history.disk,
            })),

          h('div', { style: { height: 1, background: C.lineSoft, margin: '13px 0 10px' } }),

          // Load / network / uptime rows.
          h('div', { style: { display: 'flex', flexDirection: 'column' } },
            kvRow('负载 1 / 5 / 15m',
              h('b', {
                style: {
                  fontWeight: 550, fontVariantNumeric: 'tabular-nums',
                  color: loadColour(load.one),
                },
              }, `${fmtLoad(load.one)} · ${fmtLoad(load.five)} · ${fmtLoad(load.fifteen)}`)),
            kvRow('实时网速 ↓ / ↑',
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 } },
                h(SparkDual, {
                  a: history.net, b: history.netTx, colorA: PAL.blue, colorB: PAL.amber,
                  w: 56, height: 16,
                }),
                h('b', {
                  style: { fontWeight: 550, color: C.value, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
                }, `${fmtRate(net.rxPerSec)} · ${fmtRate(net.txPerSec)}`))),
            kvRow('累计流量（自开机）',
              h('b', {
                title: '自开机以来累计流量（不含回环接口）',
                style: { fontWeight: 550, color: C.value, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
              }, Number.isFinite(totalTraffic)
                ? `总 ${fmtBytes(totalTraffic)}（↓ ${fmtBytes(rxTotal)} · ↑ ${fmtBytes(txTotal)}）`
                : '—')),
            kvRow('运行时间',
              h('b', { style: { fontWeight: 550, color: C.value, fontVariantNumeric: 'tabular-nums' } },
                fmtUptime(s.uptime)))),

          // Top 3 processes (sorted by CPU desc).
          h('div', {
            style: {
              display: 'flex', alignItems: 'baseline', justifyContent: 'space-between',
              margin: '12px 0 7px',
            },
          },
            h('span', { style: { fontSize: 10.5, color: C.muted } }, 'Top 3 进程'),
            h('span', { style: { fontSize: 9.5, color: C.faint } }, '按 CPU · 实时')),
          h('div', {
            style: {
              display: 'flex', flexDirection: 'column', gap: 5, background: C.block,
              border: `1px solid ${C.blockLine}`, borderRadius: 10, padding: '7px 10px',
            },
          }, [0, 1, 2].map((i) => {
            const p = top[i]
            const hasCpu = p && Number.isFinite(p.cpu)
            const procLv = !hasCpu ? '' : p.cpu >= 50 ? 'bad' : p.cpu >= 20 ? 'warn' : ''
            return h('div', {
              key: i,
              style: {
                display: 'grid', gridTemplateColumns: '1fr 46px 58px', gap: 8,
                alignItems: 'center', fontSize: 10.5,
              },
            },
              h('span', {
                style: {
                  color: C.value, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                },
                title: p ? p.name : '',
              }, p ? p.name : '—'),
              h('span', {
                style: {
                  textAlign: 'right', color: colorFor(procLv, C.value), fontWeight: 550,
                  fontVariantNumeric: 'tabular-nums',
                },
              }, hasCpu ? `${p.cpu.toFixed(1)}%` : '—'),
              h('span', {
                style: { textAlign: 'right', color: C.muted, fontVariantNumeric: 'tabular-nums' },
              }, p ? fmtMem(p.rss) : '—'))
          })),

          // Key services as compact pills with their memory usage.
          h('div', { style: { fontSize: 10.5, color: C.muted, margin: '12px 0 7px' } }, '关键服务'),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 5 } },
            services.length
              ? services.map((svc) => h('span', {
                key: svc.name,
                title: `${svc.name} · ${svc.state || (svc.active ? 'active' : 'inactive')}`,
                style: {
                  display: 'inline-flex', alignItems: 'center', gap: 4, padding: '3px 7px',
                  borderRadius: 999, background: C.block, border: `1px solid ${C.blockLine}`,
                  fontSize: 10, color: C.muted, whiteSpace: 'nowrap',
                },
              },
                h(Dot, { color: svc.active ? PAL.green : PAL.red, size: 5 }),
                h('span', null, svc.name),
                h('span', {
                  style: {
                    fontSize: 9.5, color: C.faint, fontWeight: 500,
                    fontVariantNumeric: 'tabular-nums', marginLeft: 1,
                  },
                }, fmtMem(svc.memory))))
              : h('span', { style: { fontSize: 10, color: C.faint } }, '—')),

          // Footer: last update time + polling hint.
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              fontSize: 10, color: C.faint, marginTop: 12, paddingTop: 9,
              borderTop: `1px solid ${C.lineSoft}`,
            },
          },
            h('span', null, `更新于 ${fmtTime(data.at)}`),
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
              h(Dot, { color: PAL.green, size: 5 }),
              '每 1 秒刷新')))
      }

      const popover = h('div', {
        ref: popRef,
        style: {
          position: 'fixed', left: pos.left, top: pos.top, width: 380, boxSizing: 'border-box',
          maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', overflowX: 'hidden',
          background: C.card, color: C.ink,
          border: `1px solid ${C.line}`, borderRadius: 16,
          padding: '15px 16px 13px', boxShadow: C.shadow,
          zIndex: 1000, fontFamily: 'inherit', fontSize: 12, lineHeight: 1.35,
        },
      },
        // Header: title + live badge on the left, refresh button on the right.
        h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
            h('span', { style: { fontSize: 13, fontWeight: 650, letterSpacing: '.1px', color: C.ink } }, '服务器状态'),
            h('span', {
              style: {
                display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10,
                color: '#1d9a60', background: '#ecf9f2',
                borderRadius: 999, padding: '3px 7px', whiteSpace: 'nowrap',
              },
            }, h(Dot, { color: PAL.green, size: 5 }), '实时')),
          h('button', {
            type: 'button', onClick: () => load(true), title: '立即刷新', disabled: loading,
            style: {
              background: 'transparent', border: `1px solid ${C.line}`,
              color: C.muted, borderRadius: 7, fontSize: 11, padding: '4px 9px',
              cursor: loading ? 'default' : 'pointer', fontFamily: 'inherit',
              display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap',
              opacity: loading ? 0.7 : 1,
            },
          }, loading ? '刷新中…' : '↻ 刷新')),

        error ? h('div', { style: { marginTop: 10, fontSize: 11, color: PAL.red } }, `获取失败：${error}`) : null,

        data
          ? renderBody()
          : h('div', { style: { marginTop: 13, fontSize: 11, color: C.faint } },
            error ? '暂无数据，请稍后重试' : '正在连接…'))

      const trigger = h('button', {
        ref: btnRef,
        type: 'button',
        onClick: () => setOpen((v) => !v),
        title: '点击展开服务器状态（CPU 四核 / 内存 / Swap / 磁盘 / 负载 / 网络 / Top 3 进程 / 关键服务）',
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6,
          fontSize: 11, padding: '5px 9px', borderRadius: 8, lineHeight: 1.3,
          border: `1px solid ${alert ? '#f1d49b' : C.line}`,
          background: alert ? '#fffbf2' : 'var(--dsw-alias-bg-layer-1, #fff)',
          color: alert ? '#b26a00' : '#344054',
          cursor: 'pointer', whiteSpace: 'nowrap', transition: 'all .2s',
        },
      },
        h('svg', { width: 13, height: 13, viewBox: '0 0 24 24', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('rect', { x: 2, y: 3, width: 20, height: 7, rx: 1.5 }),
          h('rect', { x: 2, y: 14, width: 20, height: 7, rx: 1.5 }),
          h('circle', { cx: 6, cy: 6.5, r: 1, fill: 'currentColor', stroke: 'none' }),
          h('circle', { cx: 6, cy: 17.5, r: 1, fill: 'currentColor', stroke: 'none' })),
        h('span', null, concise),
        h('span', { style: { fontSize: 9, opacity: .7 } }, open ? '▴' : '▾'))

      return h(React.Fragment, null,
        trigger,
        open && portal ? portal(popover, document.body) : null)
    }

    function loadColour(v) {
      if (!Number.isFinite(v)) return C.value
      if (v >= 8) return PAL.red
      if (v >= 4) return PAL.amber
      return C.value
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        return ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'server-monitor',
          order: 25,
        }, Panel)), 'server-monitor: header chip')
      },
    }
  },
})

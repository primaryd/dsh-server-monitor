/**
 * Server monitor — background collector worker.
 *
 * Runs `who`, `systemctl` and the synchronous /proc scans off DSH's main
 * event loop. The main thread only keeps the latest snapshot and asks this
 * worker for a refresh when that snapshot is older than its refresh window.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { collect } from './index.js'

const cfg = workerData || {}
let busy = false

async function refresh() {
  if (busy) return
  busy = true
  try {
    let data
    try {
      data = await collect(cfg.services, cfg.processes)
    } catch (e) {
      parentPort.postMessage({ type: 'error', error: String(e && e.message || e) })
      return
    }
    parentPort.postMessage({ type: 'snapshot', data })
  } finally {
    busy = false
  }
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'refresh') void refresh()
  else if (msg.type === 'stop') process.exit(0)
})

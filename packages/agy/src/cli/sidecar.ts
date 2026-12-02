#!/usr/bin/env node
import { startAgySidecar } from '../daemon.js'

const paused = process.env.NOEMA_WAKEUP_PAUSED === '1' || process.env.NOEMA_WAKEUP_PAUSED === 'true'
const handle = await startAgySidecar({ paused })

let stopping = false
const shutdown = async () => {
  if (stopping) return
  stopping = true
  await handle.stop()
  process.exit(0)
}

process.on('SIGINT', () => {
  void shutdown()
})
process.on('SIGTERM', () => {
  void shutdown()
})

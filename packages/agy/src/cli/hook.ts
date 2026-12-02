#!/usr/bin/env node
import { type AntigravityHookInput, runPreInvocationHook, runStopHook } from '../hooks.js'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const mode = process.argv[2]
const raw = (await readStdin()).trim()
let input: AntigravityHookInput = {}
if (raw.length > 0) {
  try {
    input = JSON.parse(raw) as AntigravityHookInput
  } catch {
    input = {}
  }
}

if (mode === 'pre-invocation') {
  const out = await runPreInvocationHook(input)
  process.stdout.write(`${JSON.stringify(out)}\n`)
} else if (mode === 'stop') {
  const out = await runStopHook(input)
  process.stdout.write(`${JSON.stringify(out)}\n`)
} else {
  process.stdout.write('{}\n')
}

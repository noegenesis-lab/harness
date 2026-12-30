async function requestJson(url, options) {
  const resp = await fetch(url, {
    headers: { 'content-type': 'application/json' },
    ...options,
  })
  const data = await resp.json().catch(() => ({}))
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`)
  }
  return data
}

export function fetchState() {
  return requestJson('/api/state')
}

export function fetchTraces({ rootRunId, type, limit = 200 } = {}) {
  const params = new URLSearchParams()
  if (rootRunId) params.set('rootRunId', rootRunId)
  if (type) params.set('type', type)
  params.set('limit', String(limit))
  return requestJson(`/api/traces?${params.toString()}`)
}

export function fetchOutput(delegationId, { turnIndex, offset = 0, maxChars = 16384, tail } = {}) {
  const params = new URLSearchParams()
  if (turnIndex !== undefined) params.set('turnIndex', String(turnIndex))
  params.set('offset', String(offset))
  params.set('maxChars', String(maxChars))
  if (tail) params.set('tail', 'true')
  return requestJson(`/api/delegations/${encodeURIComponent(delegationId)}/output?${params.toString()}`)
}

export function spawnDelegation(payload) {
  return requestJson('/api/delegations/spawn', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function steerDelegation(delegationId, message) {
  return requestJson(`/api/delegations/${encodeURIComponent(delegationId)}/steer`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  })
}

export function abortDelegation(delegationId) {
  return requestJson(`/api/delegations/${encodeURIComponent(delegationId)}/abort`, {
    method: 'POST',
  })
}

export function cancelDelegation(delegationId, cascade = false) {
  return requestJson(`/api/delegations/${encodeURIComponent(delegationId)}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ cascade }),
  })
}

export function cancelRootRun(rootRunId) {
  return requestJson(`/api/runs/${encodeURIComponent(rootRunId)}/cancel`, {
    method: 'POST',
  })
}

export function subscribeEvents({ onEvent, onStatus }) {
  const es = new EventSource('/api/events')
  es.onopen = () => onStatus?.(true)
  es.onerror = () => onStatus?.(false)
  const types = ['spawn', 'send', 'message', 'turn_settled', 'wakeup', 'error']
  for (const type of types) {
    es.addEventListener(type, (ev) => {
      try {
        onEvent?.(JSON.parse(ev.data))
      } catch {
        // Ignore malformed event chunks.
      }
    })
  }
  return () => es.close()
}

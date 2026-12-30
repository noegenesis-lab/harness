export function renderTraces(container, events, autoScroll) {
  container.replaceChildren()
  if (!events || events.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '暂无匹配事件'
    container.append(empty)
    return
  }

  for (const ev of events) {
    const row = document.createElement('div')
    row.className = 'trace-row'

    const seq = document.createElement('span')
    seq.className = 'hint'
    seq.textContent = `#${ev.seq}`

    const type = document.createElement('span')
    type.className = `trace-type t-${ev.type}`
    type.textContent = ev.type

    const target = document.createElement('span')
    target.className = 'hint'
    target.textContent = ev.harness || ev.sessionId || '-'

    const summary = document.createElement('span')
    const parts = []
    if (ev.delegationId) parts.push(ev.delegationId)
    if (ev.ruleId) parts.push(`rule=${ev.ruleId}`)
    if (ev.payload?.error) parts.push(`err=${ev.payload.error}`)
    else if (ev.payload?.outputPreview) parts.push(String(ev.payload.outputPreview).slice(0, 140))
    else if (ev.payload?.mode) parts.push(`mode=${ev.payload.mode}`)
    else if (ev.payload?.source) parts.push(`source=${ev.payload.source}`)
    summary.textContent = parts.join(' · ') || JSON.stringify(ev.payload || {})

    row.append(seq, type, target, summary)
    container.append(row)
  }

  if (autoScroll) {
    container.scrollTop = container.scrollHeight
  }
}

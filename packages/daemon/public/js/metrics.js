export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(2)}s`
}

export function formatTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

export function formatCost(usd) {
  if (!Number.isFinite(usd) || usd <= 0) return '$0'
  return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`
}

export function renderMetrics(kpiContainer, tableContainer, metrics) {
  kpiContainer.replaceChildren()
  const totals = metrics?.totals ?? {}
  const cards = [
    ['总委派', String(metrics?.delegationCount ?? 0)],
    ['运行中', String(metrics?.activeCount ?? 0)],
    ['总轮次', String(totals.turns ?? 0)],
    ['输入 Token', formatTokens(totals.inputTokens ?? 0)],
    ['输出 Token', formatTokens(totals.outputTokens ?? 0)],
    ['总耗时', formatDuration(totals.durationMs ?? 0)],
    ['估算费用', formatCost(totals.costUsd ?? 0)],
  ]
  for (const [label, value] of cards) {
    const card = document.createElement('div')
    card.className = 'kpi-card'
    const lbl = document.createElement('div')
    lbl.className = 'kpi-label'
    lbl.textContent = label
    const val = document.createElement('div')
    val.className = 'kpi-value'
    val.textContent = value
    card.append(lbl, val)
    kpiContainer.append(card)
  }

  tableContainer.replaceChildren()
  const entries = Object.entries(metrics?.byHarness ?? {})
  if (entries.length === 0) {
    const empty = document.createElement('span')
    empty.className = 'hint'
    empty.textContent = '暂无遥测数据'
    tableContainer.append(empty)
    return
  }

  const table = document.createElement('table')
  table.className = 'metrics-table'
  const thead = document.createElement('thead')
  const hrow = document.createElement('tr')
  for (const h of ['Harness', '任务数', '轮次', '输入', '输出', '缓存', '工具调用', '耗时', '费用']) {
    const th = document.createElement('th')
    th.textContent = h
    hrow.append(th)
  }
  thead.append(hrow)
  table.append(thead)

  const tbody = document.createElement('tbody')
  for (const [harness, info] of entries) {
    const t = info.totals ?? {}
    const tr = document.createElement('tr')
    const cols = [
      harness,
      String(info.delegations ?? 0),
      String(t.turns ?? 0),
      formatTokens(t.inputTokens ?? 0),
      formatTokens(t.outputTokens ?? 0),
      formatTokens(t.cacheTokens ?? 0),
      String(t.toolCallCount ?? 0),
      formatDuration(t.durationMs ?? 0),
      formatCost(t.costUsd ?? 0),
    ]
    for (const c of cols) {
      const td = document.createElement('td')
      td.textContent = c
      tr.append(td)
    }
    tbody.append(tr)
  }
  table.append(tbody)
  tableContainer.append(table)
}

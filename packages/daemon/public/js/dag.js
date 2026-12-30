const NODE_W = 188
const NODE_H = 62
const COL_GAP = 56
const ROW_GAP = 16
const PAD = 16

const STATUS_COLORS = {
  running: '#f5a623',
  starting: '#4c9aff',
  idle: '#38c172',
  failed: '#ef5350',
  cancelled: '#64748b',
  closed: '#64748b',
}

/**
 * Pure DAG layout grouped by depth columns (`depth = 1, 2, 3...`).
 * Returns positioned nodes, directed edges, and SVG canvas dimensions.
 */
export function computeDagLayout(delegations) {
  const byId = new Map(delegations.map((d) => [d.id, d]))
  const columns = new Map()
  let maxCol = 0

  for (const d of delegations) {
    const col = Math.max(0, (d.depth || 1) - 1)
    if (col > maxCol) maxCol = col
    const list = columns.get(col) ?? []
    list.push(d)
    columns.set(col, list)
  }

  for (const list of columns.values()) {
    list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  }

  const nodes = []
  const posById = new Map()
  let maxRows = 0

  for (const [col, list] of columns.entries()) {
    if (list.length > maxRows) maxRows = list.length
    list.forEach((d, row) => {
      const x = PAD + col * (NODE_W + COL_GAP)
      const y = PAD + row * (NODE_H + ROW_GAP)
      posById.set(d.id, { x, y })
      nodes.push({ data: d, x, y, width: NODE_W, height: NODE_H })
    })
  }

  const edges = []
  for (const d of delegations) {
    if (!d.parentDelegationId || !byId.has(d.parentDelegationId)) continue
    const from = posById.get(d.parentDelegationId)
    const to = posById.get(d.id)
    if (!from || !to) continue
    edges.push({
      x1: from.x + NODE_W,
      y1: from.y + NODE_H / 2,
      x2: to.x,
      y2: to.y + NODE_H / 2,
      status: d.status,
    })
  }

  const width = Math.max(420, PAD * 2 + (maxCol + 1) * NODE_W + maxCol * COL_GAP)
  const height = Math.max(180, PAD * 2 + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP)
  return { nodes, edges, width, height }
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v))
  }
  return el
}

export function renderDag(container, delegations, selectedId, onSelect) {
  container.replaceChildren()
  if (delegations.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '暂无委派节点。点击右上角「启动 L0 会话」或由外部宿主发起任务。'
    container.append(empty)
    return
  }

  const layout = computeDagLayout(delegations)
  const svg = svgEl('svg', {
    class: 'dag-svg',
    width: layout.width,
    height: layout.height,
    viewBox: `0 0 ${layout.width} ${layout.height}`,
  })

  for (const edge of layout.edges) {
    const mx = (edge.x1 + edge.x2) / 2
    svg.append(
      svgEl('path', {
        d: `M ${edge.x1} ${edge.y1} C ${mx} ${edge.y1}, ${mx} ${edge.y2}, ${edge.x2} ${edge.y2}`,
        fill: 'none',
        stroke: STATUS_COLORS[edge.status] ?? '#4b5563',
        'stroke-width': 1.6,
        'stroke-opacity': 0.72,
      }),
    )
  }

  for (const node of layout.nodes) {
    const d = node.data
    const color = STATUS_COLORS[d.status] ?? '#64748b'
    const g = svgEl('g', {
      class: d.id === selectedId ? 'dag-node selected' : 'dag-node',
      transform: `translate(${node.x}, ${node.y})`,
    })
    g.addEventListener('click', () => onSelect(d.id))

    g.append(
      svgEl('rect', {
        width: node.width,
        height: node.height,
        rx: 9,
        fill: '#1c2532',
        stroke: '#2a3647',
        'stroke-width': 1.2,
      }),
    )
    g.append(
      svgEl('circle', {
        cx: 14,
        cy: 18,
        r: 4.5,
        fill: color,
      }),
    )

    const title = svgEl('text', {
      x: 25,
      y: 22,
      fill: '#e6edf5',
      'font-size': 12,
      'font-weight': 600,
    })
    const label = d.name || d.id
    title.textContent = label.length > 20 ? `${label.slice(0, 19)}…` : label
    g.append(title)

    const meta = svgEl('text', {
      x: 12,
      y: 42,
      fill: '#93a4b8',
      'font-size': 10.5,
      'font-family': 'ui-monospace, SFMono-Regular, Menlo, monospace',
    })
    const turnCount = Array.isArray(d.turns) ? d.turns.length : 0
    meta.textContent = `${d.harness} · L${d.depth || 1} · ${d.status} · ${turnCount}t`
    g.append(meta)

    svg.append(g)
  }

  container.append(svg)
}

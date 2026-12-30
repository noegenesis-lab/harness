import { fetchState, fetchTraces, spawnDelegation, subscribeEvents } from './api.js'
import { renderDag } from './dag.js'
import { renderInspector } from './inspector.js'
import { renderMetrics } from './metrics.js'
import { renderTraces } from './traces.js'

const state = {
  backend: '-',
  connectedHosts: [],
  delegations: [],
  metrics: null,
  traces: [],
  selectedId: undefined,
  runFilter: '',
  traceTypeFilter: '',
  showClosed: true,
  autoScroll: true,
}

const el = {
  connDot: document.getElementById('conn-dot'),
  meta: document.getElementById('daemon-meta'),
  runFilter: document.getElementById('run-filter'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnOpenLaunch: document.getElementById('btn-open-launch'),
  btnCloseLaunch: document.getElementById('btn-close-launch'),
  launchDialog: document.getElementById('launch-dialog'),
  launchForm: document.getElementById('launch-form'),
  launchError: document.getElementById('launch-error'),
  kpiStrip: document.getElementById('kpi-strip'),
  dagViewport: document.getElementById('dag-viewport'),
  dagCount: document.getElementById('dag-count'),
  showClosed: document.getElementById('toggle-show-closed'),
  harnessTable: document.getElementById('harness-table'),
  inspectorBody: document.getElementById('inspector-body'),
  inspectorBadge: document.getElementById('inspector-badge'),
  traceList: document.getElementById('trace-list'),
  traceTypeFilter: document.getElementById('trace-type-filter'),
  autoScroll: document.getElementById('toggle-auto-scroll'),
}

function updateRunFilterOptions() {
  const roots = [...new Set(state.delegations.map((d) => d.rootRunId || d.id))]
  const prev = state.runFilter
  el.runFilter.replaceChildren()
  const allOpt = document.createElement('option')
  allOpt.value = ''
  allOpt.textContent = '全部'
  el.runFilter.append(allOpt)
  for (const rootId of roots) {
    const opt = document.createElement('option')
    opt.value = rootId
    opt.textContent = rootId
    el.runFilter.append(opt)
  }
  el.runFilter.value = roots.includes(prev) ? prev : ''
  state.runFilter = el.runFilter.value
}

function renderAll() {
  el.meta.textContent = `storage=${state.backend} · hosts=${state.connectedHosts.join(', ') || 'none'}`
  renderMetrics(el.kpiStrip, el.harnessTable, state.metrics)

  const filteredDelegations = state.delegations.filter((d) => {
    if (state.runFilter && (d.rootRunId || d.id) !== state.runFilter) return false
    if (!state.showClosed && (d.status === 'closed' || d.status === 'cancelled')) return false
    return true
  })
  el.dagCount.textContent = `${filteredDelegations.length} 个节点`
  renderDag(el.dagViewport, filteredDelegations, state.selectedId, (id) => {
    state.selectedId = id
    renderAll()
  })

  const selected = state.delegations.find((d) => d.id === state.selectedId)
  renderInspector(el.inspectorBody, el.inspectorBadge, selected, refresh)

  const filteredTraces = state.traces.filter((ev) => {
    if (state.runFilter && ev.rootRunId !== state.runFilter) return false
    if (state.traceTypeFilter && ev.type !== state.traceTypeFilter) return false
    return true
  })
  renderTraces(el.traceList, filteredTraces, state.autoScroll)
}

async function refresh() {
  const [snap, traceData] = await Promise.all([
    fetchState(),
    fetchTraces({ limit: 200 }),
  ])
  state.backend = snap.backend || 'sqlite'
  state.connectedHosts = snap.connectedHosts || []
  state.delegations = snap.delegations || []
  state.metrics = snap.metrics || null
  state.traces = traceData.events || []
  updateRunFilterOptions()
  renderAll()
}

el.btnRefresh.addEventListener('click', () => {
  void refresh()
})
el.runFilter.addEventListener('change', () => {
  state.runFilter = el.runFilter.value
  renderAll()
})
el.showClosed.addEventListener('change', () => {
  state.showClosed = el.showClosed.checked
  renderAll()
})
el.traceTypeFilter.addEventListener('change', () => {
  state.traceTypeFilter = el.traceTypeFilter.value
  renderAll()
})
el.autoScroll.addEventListener('change', () => {
  state.autoScroll = el.autoScroll.checked
})

el.btnOpenLaunch.addEventListener('click', () => {
  el.launchError.hidden = true
  el.launchDialog.showModal()
})
el.btnCloseLaunch.addEventListener('click', () => {
  el.launchDialog.close()
})
el.launchForm.addEventListener('submit', async (ev) => {
  ev.preventDefault()
  el.launchError.hidden = true
  const fd = new FormData(el.launchForm)
  const payload = {
    harness: String(fd.get('harness') || 'pi'),
    prompt: String(fd.get('prompt') || '').trim(),
  }
  const name = String(fd.get('name') || '').trim()
  const cwd = String(fd.get('cwd') || '').trim()
  const model = String(fd.get('model') || '').trim()
  if (name) payload.name = name
  if (cwd) payload.cwd = cwd
  if (model) payload.model = model
  try {
    const created = await spawnDelegation(payload)
    state.selectedId = created.delegationId
    el.launchForm.reset()
    el.launchDialog.close()
    await refresh()
  } catch (error) {
    el.launchError.hidden = false
    el.launchError.textContent = error.message
  }
})

let refreshTimer
subscribeEvents({
  onStatus(online) {
    el.connDot.classList.toggle('online', online)
  },
  onEvent(event) {
    state.traces.push(event)
    if (state.traces.length > 300) {
      state.traces.splice(0, state.traces.length - 300)
    }
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      void refresh()
    }, 120)
    renderAll()
  },
})

void refresh()

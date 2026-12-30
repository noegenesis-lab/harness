import {
  abortDelegation,
  cancelDelegation,
  cancelRootRun,
  fetchOutput,
  steerDelegation,
} from './api.js'
import { formatCost, formatDuration, formatTokens } from './metrics.js'

function appendMetaRow(dl, label, value) {
  if (!value) return
  const dt = document.createElement('dt')
  dt.textContent = label
  const dd = document.createElement('dd')
  dd.textContent = value
  dl.append(dt, dd)
}

export function renderInspector(container, badgeEl, delegation, onMutated) {
  container.replaceChildren()
  if (!delegation) {
    badgeEl.textContent = '未选择'
    const empty = document.createElement('p')
    empty.className = 'empty-state'
    empty.textContent = '点击左侧拓扑节点查看血缘、轮次遥测、落盘输出或执行人工干预。'
    container.append(empty)
    return
  }

  badgeEl.textContent = delegation.status
  badgeEl.className = `badge status-${delegation.status}`

  const dl = document.createElement('dl')
  dl.className = 'detail-grid'
  appendMetaRow(dl, 'ID', delegation.id)
  appendMetaRow(dl, 'Harness', `${delegation.harness} (L${delegation.depth || 1})`)
  appendMetaRow(dl, 'Root Run', delegation.rootRunId || delegation.id)
  appendMetaRow(dl, 'Parent', delegation.parentDelegationId || delegation.parentSessionId)
  appendMetaRow(dl, 'Caller Host', delegation.callerHost)
  appendMetaRow(dl, 'CWD', delegation.cwd)
  appendMetaRow(dl, '错误', delegation.lastError)
  container.append(dl)

  const actionRow = document.createElement('div')
  actionRow.className = 'action-row'
  const statusMsg = document.createElement('p')
  statusMsg.className = 'hint'

  const runAction = async (label, fn) => {
    try {
      statusMsg.textContent = `执行中：${label}...`
      await fn()
      statusMsg.textContent = `已完成：${label}`
      await onMutated?.()
    } catch (error) {
      statusMsg.textContent = `失败：${error.message}`
    }
  }

  const btnAbort = document.createElement('button')
  btnAbort.className = 'btn btn-sm'
  btnAbort.textContent = 'Abort 当前轮'
  btnAbort.addEventListener('click', () => runAction('Abort', () => abortDelegation(delegation.id)))

  const btnCancel = document.createElement('button')
  btnCancel.className = 'btn btn-sm btn-danger'
  btnCancel.textContent = 'Cancel'
  btnCancel.addEventListener('click', () =>
    runAction('Cancel', () => cancelDelegation(delegation.id, false)),
  )

  const btnCascade = document.createElement('button')
  btnCascade.className = 'btn btn-sm btn-danger'
  btnCascade.textContent = '级联 Cancel 子树'
  btnCascade.addEventListener('click', () =>
    runAction('级联 Cancel 子树', () => cancelDelegation(delegation.id, true)),
  )

  const btnCancelRun = document.createElement('button')
  btnCancelRun.className = 'btn btn-sm btn-danger'
  btnCancelRun.textContent = 'Cancel 整棵 Run'
  btnCancelRun.addEventListener('click', () =>
    runAction('Cancel 整棵 Run', () => cancelRootRun(delegation.rootRunId || delegation.id)),
  )

  actionRow.append(btnAbort, btnCancel, btnCascade, btnCancelRun)
  container.append(actionRow)

  const steerForm = document.createElement('form')
  steerForm.className = 'steer-form'
  const steerInput = document.createElement('input')
  steerInput.type = 'text'
  steerInput.placeholder = '输入 steer 人工干预指令...'
  const steerBtn = document.createElement('button')
  steerBtn.type = 'submit'
  steerBtn.className = 'btn btn-sm btn-primary'
  steerBtn.textContent = 'Steer'
  steerForm.append(steerInput, steerBtn)
  steerForm.addEventListener('submit', (ev) => {
    ev.preventDefault()
    const msg = steerInput.value.trim()
    if (!msg) return
    void runAction('Steer', async () => {
      await steerDelegation(delegation.id, msg)
      steerInput.value = ''
    })
  })
  container.append(steerForm, statusMsg)

  const outputBox = document.createElement('pre')
  outputBox.className = 'output-box'
  outputBox.hidden = true

  const turnList = document.createElement('div')
  turnList.className = 'turn-list'
  for (const turn of delegation.turns || []) {
    const item = document.createElement('div')
    item.className = 'turn-item'

    const head = document.createElement('div')
    head.className = 'turn-head'
    const m = turn.metrics || {}
    const metricBits = [
      `Turn #${turn.turnIndex}`,
      turn.ok === undefined ? 'running' : turn.ok ? 'ok' : 'failed',
    ]
    if (m.durationMs !== undefined) metricBits.push(formatDuration(m.durationMs))
    if (m.inputTokens !== undefined || m.outputTokens !== undefined) {
      metricBits.push(`${formatTokens(m.inputTokens)}→${formatTokens(m.outputTokens)}`)
    }
    if (m.costUsd !== undefined) metricBits.push(formatCost(m.costUsd))

    const span = document.createElement('span')
    span.textContent = metricBits.join(' · ')
    head.append(span)

    if (turn.outputFilePath) {
      const btnFull = document.createElement('button')
      btnFull.type = 'button'
      btnFull.className = 'btn btn-sm'
      btnFull.textContent = '查看完整输出'
      btnFull.addEventListener('click', async () => {
        try {
          outputBox.hidden = false
          outputBox.textContent = '加载中...'
          const data = await fetchOutput(delegation.id, { turnIndex: turn.turnIndex, tail: false })
          outputBox.textContent = data.content || '(空输出)'
        } catch (error) {
          outputBox.textContent = `读取失败: ${error.message}`
        }
      })
      head.append(btnFull)
    }

    const preview = document.createElement('pre')
    preview.className = 'turn-preview'
    preview.textContent = turn.error || turn.outputPreview || turn.promptPreview || ''
    item.append(head, preview)
    turnList.append(item)
  }

  container.append(turnList, outputBox)
}

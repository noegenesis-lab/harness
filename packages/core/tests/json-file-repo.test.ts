import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { JsonFileWakeupRepository } from '../src/runtime/json-file-repo.js'

describe('runtime/JsonFileWakeupRepository', () => {
  let workDir: string

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'noema-json-repo-'))
  })

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true })
  })

  it('persists scripts, stream sources, rules, and staged contexts atomically across reloads', async () => {
    const dbPath = join(workDir, 'state', 'wakeup.json')
    const repo = await JsonFileWakeupRepository.open(dbPath)

    await repo.putScript({
      id: 'mail-check',
      name: 'Mail Check',
      kind: 'trigger',
      source: { kind: 'path', path: '/scripts/mail-check.mjs' },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    await repo.putStreamSource({
      id: 'qq-main',
      name: 'QQ Main',
      command: ['qq-cli', 'event', 'watch', '--continuous'],
      parseMode: 'ndjson',
      enabled: true,
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    await repo.putRule({
      id: 'rule-1',
      name: 'Rule 1',
      status: 'active',
      target: { kind: 'session', sessionId: 'pi-current' },
      trigger: { ref: { kind: 'id', id: 'mail-check' } },
      drivers: [{ kind: 'interval', intervalMs: 60_000 }],
      state: { cursor: 'abc' },
      wakeupTimestamps: [],
      consecutiveErrors: 0,
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    await repo.putStagedContext({
      id: 'ctx-1',
      scopeKey: 'session:pi-current',
      ruleId: 'rule-1',
      ruleName: 'Rule 1',
      content: 'Staged summary',
      createdAt: '2026-12-02T00:00:00.000Z',
    })

    // Reopen fresh instance from disk
    const reopened = await JsonFileWakeupRepository.open(dbPath)
    expect(reopened.getScript('mail-check')?.name).toBe('Mail Check')
    expect(reopened.getStreamSource('qq-main')?.parseMode).toBe('ndjson')
    expect(reopened.getRule('rule-1')?.state).toEqual({ cursor: 'abc' })
    expect(reopened.listStagedContexts('session:pi-current')).toHaveLength(1)

    await reopened.deleteStagedContexts(['ctx-1'])
    const reopened2 = await JsonFileWakeupRepository.open(dbPath)
    expect(reopened2.listStagedContexts('session:pi-current')).toHaveLength(0)
  })

  it('serializes delete after queued put and rolls back in-memory state when disk write fails', async () => {
    const dbPath = join(workDir, 'queued.json')
    const repo = await JsonFileWakeupRepository.open(dbPath)

    // Queue a put followed immediately by delete without awaiting put first
    const putPromise = repo.putScript({
      id: 'ephemeral',
      name: 'Ephemeral',
      kind: 'trigger',
      source: { kind: 'path', path: '/tmp/ephemeral.mjs' },
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    })
    const deletePromise = repo.deleteScript('ephemeral')
    const [, deleted] = await Promise.all([putPromise, deletePromise])
    expect(deleted).toBe(true)
    expect(repo.getScript('ephemeral')).toBeUndefined()

    // Force rename failure by pointing filePath at an existing directory
    const dirTarget = join(workDir, 'dir-collision')
    await mkdir(dirTarget, { recursive: true })
    const failingRepo = await JsonFileWakeupRepository.open(join(workDir, 'unused.json'))
    // Create a repo whose target path becomes a directory before persist
    const collidePath = join(workDir, 'will-be-dir')
    const repo2 = await JsonFileWakeupRepository.open(collidePath)
    await mkdir(collidePath, { recursive: true })
    await expect(
      repo2.putScript({
        id: 'should-rollback',
        name: 'Rollback',
        kind: 'trigger',
        source: { kind: 'path', path: '/tmp/rb.mjs' },
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      }),
    ).rejects.toThrow()
    // Memory must stay untouched and temporary files must be cleaned up
    expect(repo2.getScript('should-rollback')).toBeUndefined()
    const files = await readdir(workDir)
    expect(files.filter((f) => f.endsWith('.tmp'))).toHaveLength(0)
    expect(failingRepo.listScripts()).toHaveLength(0)
  })
})

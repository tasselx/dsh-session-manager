import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  archiveSessionInRegistry,
  locateSession,
  purgeSessionRecord,
  readDefaultPresetRatio,
  setEngineThreshold,
  unarchive,
} from '../src/index.js'
import { dismissLegacyOfficialDot, rowStatusDot } from '../src/client/status.js'

const sid = 'session-0a1b2c3d' as SessionId

function fakeContext(services: Record<string, unknown>): Context {
  return {
    get(name: string): unknown {
      return services[name]
    },
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
    ...services,
  } as unknown as Context
}

const official = (overrides: Partial<{ running?: boolean; pendingInteraction?: unknown; completionUnread?: boolean }> = {}) => ({
  running: false,
  pendingInteraction: undefined,
  completionUnread: false,
  ...overrides,
})

describe('locateSession (DSH 0.4 snapshot.location)', () => {
  it('prefers the official snapshot location over the legacy private locate()', () => {
    const locate = vi.fn(() => ({ path: '/legacy/session.jsonl' }))
    const ctx = fakeContext({ sessionPersistence: { locate } })
    const item = {
      header: { id: sid },
      location: { kind: 'jsonl', path: '/official/session.jsonl' },
    }
    expect(locateSession(ctx, item)).toEqual({ path: '/official/session.jsonl' })
    expect(locate).not.toHaveBeenCalled()
  })

  it('falls back to legacy locate(meta) when the snapshot has no location', () => {
    const locate = vi.fn(() => ({ path: '/legacy/session.jsonl' }))
    const ctx = fakeContext({ sessionPersistence: { locate } })
    expect(locateSession(ctx, { header: { id: sid } })).toEqual({ path: '/legacy/session.jsonl' })
    expect(locate).toHaveBeenCalledWith({ id: sid })
  })

  it('returns undefined for backends without artifacts (SQLite / 0.4 list without locate)', () => {
    const ctx = fakeContext({ sessionPersistence: {} })
    expect(locateSession(ctx, { header: { id: sid } })).toBeUndefined()
    expect(locateSession(ctx, { header: { id: sid }, location: { kind: 'sqlite' } })).toBeUndefined()
  })

  it('accepts bare headers from legacy list() snapshots', () => {
    const locate = vi.fn(() => ({ path: '/legacy.jsonl' }))
    const ctx = fakeContext({ sessionPersistence: { locate } })
    expect(locateSession(ctx, { id: sid })).toEqual({ path: '/legacy.jsonl' })
  })
})

describe('WorkspaceRegistry 0.4 public archive APIs', () => {
  it('archives explicitly with stopActivity so leftover background work can be stopped', async () => {
    const archiveSession = vi.fn(async () => {})
    const ctx = fakeContext({ workspaceRegistry: { archiveSession } })
    await archiveSessionInRegistry(ctx, sid)
    expect(archiveSession).toHaveBeenCalledWith(sid, { stopActivity: true })
  })

  it('uses the public unarchiveSession and leaves the workspace domain alone', async () => {
    const unarchiveSession = vi.fn(async () => {})
    const domainGet = vi.fn()
    const ctx = fakeContext({
      workspaceRegistry: { unarchiveSession },
      storageDomain: { get: domainGet },
    })
    await unarchive(ctx, sid)
    expect(unarchiveSession).toHaveBeenCalledWith(sid)
    expect(domainGet).not.toHaveBeenCalled()
  })

  it('keeps the legacy domain + private-state fallback when unarchiveSession is absent', async () => {
    const initial = { archivedSessionIds: [sid, 'session-other'], pinnedSessionIds: ['session-pin'] }
    const set = vi.fn(async () => {})
    const registry = { state: initial as unknown }
    const workspace = { global: { get: () => initial, set } }
    const ctx = fakeContext({
      workspaceRegistry: registry,
      storageDomain: { get: (name: string) => (name === 'workspace' ? workspace : undefined) },
    })
    await unarchive(ctx, sid)
    const next = { ...initial, archivedSessionIds: ['session-other'] }
    expect(set).toHaveBeenCalledWith(next)
    expect(registry.state).toEqual(next)
  })

  it('legacy fallback is a no-op when the id is not archived', async () => {
    const initial = { archivedSessionIds: ['session-other'] }
    const set = vi.fn(async () => {})
    const registry = { state: initial as unknown }
    const ctx = fakeContext({
      workspaceRegistry: registry,
      storageDomain: { get: () => ({ global: { get: () => initial, set } }) },
    })
    await unarchive(ctx, sid)
    expect(set).not.toHaveBeenCalled()
    expect(registry.state).toBe(initial)
  })
})

describe('purgeSessionRecord (durable deletion)', () => {
  it('deletes the original directory when soft deletion moved an artifact', async () => {
    const tmp = await mkdtemp(join(process.cwd(), '.dsh-test-tmp-'))
    try {
      const artifact = join(tmp, 'session-' + sid)
      await writeFile(join(tmp, 'placeholder'), 'x')
      // Create the nested artifact directory and confirm it is removed.
      const { mkdir } = await import('node:fs/promises')
      await mkdir(artifact, { recursive: true })
      await writeFile(join(artifact, 'log.jsonl'), 'x')
      const deleteSession = vi.fn(async () => [])
      const unarchiveSession = vi.fn(async () => {})
      const ctx = fakeContext({ workspaceRegistry: { deleteSession, unarchiveSession } })
      await purgeSessionRecord(ctx, sid, { originalPath: artifact })
      await expect(stat(artifact)).rejects.toThrow()
      expect(deleteSession).not.toHaveBeenCalled()
      expect(unarchiveSession).toHaveBeenCalledWith(sid)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('uses registry.deleteSession for entries without a movable artifact (SQLite / live)', async () => {
    const deleteSession = vi.fn(async () => [])
    const unarchiveSession = vi.fn(async () => {})
    const ctx = fakeContext({ workspaceRegistry: { deleteSession, unarchiveSession } })
    await purgeSessionRecord(ctx, sid, {})
    expect(deleteSession).toHaveBeenCalledWith(sid)
    expect(unarchiveSession).toHaveBeenCalledWith(sid)
  })

  it('ignores WorkspaceUnknownSessionError but surfaces other delete failures', async () => {
    const unarchiveSession = vi.fn(async () => {})
    const unknown = Object.assign(new Error('no such session'), { name: 'WorkspaceUnknownSessionError' })
    const deleteSession = vi.fn().mockRejectedValueOnce(unknown)
    const ctx = fakeContext({ workspaceRegistry: { deleteSession, unarchiveSession } })
    await expect(purgeSessionRecord(ctx, sid, {})).resolves.toBeUndefined()
    expect(unarchiveSession).toHaveBeenCalledWith(sid)

    deleteSession.mockRejectedValueOnce(new Error('disk full'))
    await expect(purgeSessionRecord(ctx, sid, {})).rejects.toThrow('disk full')
  })

  it('tolerates a registry without deleteSession', async () => {
    const ctx = fakeContext({ workspaceRegistry: {} })
    await expect(purgeSessionRecord(ctx, sid, {})).resolves.toBeUndefined()
  })
})

describe('setEngineThreshold (DSH 0.4 frozen config)', () => {
  it('updates a mutable 0.2/0.3 config in place', () => {
    const config = { thresholdRatio: 0.8, keep: 'x' }
    const engine = { config: config as { thresholdRatio?: unknown } }
    expect(setEngineThreshold(engine, 0.5)).toBe(true)
    expect(engine.config).toBe(config)
    expect(config.thresholdRatio).toBe(0.5)
    expect(config.keep).toBe('x')
  })

  it('replaces the config reference when the resolved config is deep-frozen', () => {
    const frozen = Object.freeze({ thresholdRatio: 0.8, keep: 'x' })
    const engine: { config?: { thresholdRatio?: unknown; keep?: string } } = { config: frozen }
    expect(setEngineThreshold(engine, 0.5)).toBe(true)
    expect(engine.config).not.toBe(frozen)
    expect(engine.config).toEqual({ thresholdRatio: 0.5, keep: 'x' })
    expect(frozen.thresholdRatio).toBe(0.8)
  })

  it('is a no-op success when the threshold already matches', () => {
    const frozen = Object.freeze({ thresholdRatio: 0.8 })
    const engine = { config: frozen as { thresholdRatio?: unknown } }
    expect(setEngineThreshold(engine, 0.8)).toBe(true)
    expect(engine.config).toBe(frozen)
  })

  it('reports failure when missing or not writable', () => {
    expect(setEngineThreshold(undefined, 0.5)).toBe(false)
    expect(setEngineThreshold({}, 0.5)).toBe(false)
    const readOnly = {
      get config() {
        return Object.freeze({ thresholdRatio: 0.8 })
      },
    }
    expect(setEngineThreshold(readOnly, 0.5)).toBe(false)
  })
})

describe('readDefaultPresetRatio', () => {
  const presetYaml = [
    '- id: compaction-basic',
    '  config:',
    '    thresholdRatio: 0.65',
    '- id: other-plugin',
  ].join('\n')

  it('reads the 0.4 official readDocument() when resolve() has no file path', async () => {
    const resolve = vi.fn(async () => ({ id: 'default', title: 'Default', trust: 'user' }))
    const readDocument = vi.fn(async () => ({ content: presetYaml }))
    const ctx = fakeContext({ agentPresets: { defaultId: 'default', resolve, readDocument } })
    expect(await readDefaultPresetRatio(ctx)).toBe(0.65)
    expect(resolve).toHaveBeenCalledWith('default')
    expect(readDocument).toHaveBeenCalledWith('default')
  })

  it('continues reading the user composition file when resolve() exposes a path (0.2/0.3)', async () => {
    const tmp = await mkdtemp(join(process.cwd(), '.dsh-test-tmp-'))
    try {
      const path = join(tmp, 'agent.cordis.yml')
      await writeFile(path, presetYaml)
      const resolve = vi.fn(async () => ({ path, trust: 'user' }))
      const readDocument = vi.fn()
      const ctx = fakeContext({ agentPresets: { defaultId: 'default', resolve, readDocument } })
      expect(await readDefaultPresetRatio(ctx)).toBe(0.65)
      expect(readDocument).not.toHaveBeenCalled()
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('returns undefined instead of throwing when metadata is unavailable', async () => {
    const readDocument = vi.fn()
    const ctx = fakeContext({ agentPresets: { readDocument } })
    expect(await readDefaultPresetRatio(ctx)).toBeUndefined()
    expect(readDocument).not.toHaveBeenCalled()
  })
})

describe('row status dots (DSH 0.4 status feed)', () => {
  it('maps the official status fields when the summary no longer carries reminders', () => {
    expect(rowStatusDot({ running: false }, false, official({ running: true }))).toBe('ongoing')
    expect(rowStatusDot({}, false, official({ pendingInteraction: { kind: 'confirm' } }))).toBe('amber')
    expect(rowStatusDot({}, false, official({ completionUnread: true }))).toBe('green')
    expect(rowStatusDot({}, false, official())).toBeNull()
  })

  it('keeps the priority running > manual unread > amber > green', () => {
    const running = official({ running: true, pendingInteraction: { kind: 'confirm' }, completionUnread: true })
    expect(rowStatusDot({}, true, running)).toBe('ongoing')
    const waiting = official({ pendingInteraction: { kind: 'confirm' }, completionUnread: true })
    expect(rowStatusDot({}, true, waiting)).toBe('blue')
    expect(rowStatusDot({}, false, waiting)).toBe('amber')
  })

  it('official status overrides stale legacy summary fields on DSH 0.4', () => {
    const legacyStale = { running: false, pendingInteraction: { kind: 'confirm' }, completed: true }
    expect(rowStatusDot(legacyStale, false, official())).toBeNull()
  })

  it('keeps the legacy summary fields on DSH 0.2/0.3 (no official status)', () => {
    expect(rowStatusDot({ running: true }, true)).toBe('ongoing')
    expect(rowStatusDot({ running: false }, true)).toBe('blue')
    expect(rowStatusDot({ pendingInteraction: { kind: 'confirm' } }, false)).toBe('amber')
    expect(rowStatusDot({ completed: true }, false)).toBe('green')
    expect(rowStatusDot({}, false)).toBeNull()
  })

  it('dismisses the legacy private notification markers best-effort', () => {
    const completedNotifications = new Set(['a'])
    const pendingInteractions = new Map<string, unknown>([['b', {}]])
    const markDirty = vi.fn()
    const sessions = { manager: { completedNotifications, pendingInteractions, notifier: { markDirty } } }
    dismissLegacyOfficialDot(sessions, 'a', 'green')
    expect(completedNotifications.has('a')).toBe(false)
    expect(markDirty).toHaveBeenCalledTimes(1)
    dismissLegacyOfficialDot(sessions, 'b', 'amber')
    expect(pendingInteractions.has('b')).toBe(false)
    expect(markDirty).toHaveBeenCalledTimes(2)
    dismissLegacyOfficialDot(sessions, 'missing', 'green')
    expect(markDirty).toHaveBeenCalledTimes(2)
    const broken = {
      get manager() {
        throw new Error('boom')
      },
    }
    expect(() => dismissLegacyOfficialDot(broken, 'a', 'green')).not.toThrow()
  })
})

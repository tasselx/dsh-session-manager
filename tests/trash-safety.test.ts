/**
 * Route-level data-safety regression tests.
 *
 * These invoke the real handlers registered by `setup(ctx)` against real
 * temporary directories on disk, with a mock Cordis host that models both:
 *  - DSH 0.4 (`location` on snapshots, `unarchiveSession` / `deleteSession` on registry)
 *  - DSH 0.2 (`{ header }` snapshots, `locate` only, no `unarchiveSession` / `deleteSession`)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { setup, TRASH_LIMIT, type TrashEntry } from '../src/index.js'
import {
  DELETE_ROUTE,
  PURGE_ROUTE,
  RESTORE_ROUTE,
  STATS_ROUTE,
  TRASH_ROUTE,
} from '../src/contract.js'

type Handler = (req: unknown, res: unknown) => Promise<void>

interface MockHost {
  ctx: Context
  routes: Map<string, Handler>
  calls: { archive: string[]; unarchive: string[]; deleteSession: string[]; externalWsSets: number }
  entriesState: { entries: TrashEntry[]; thresholdRatio?: number }
  wsState: { initialized: boolean; workspaceIds: string[]; archivedSessionIds: string[] }
  sessionDir(sessionId: string): string
  trashDir(sessionId: string): string
  writeSession(sessionId: string, payload: string): string
  writeDir(dir: string, payload: string, extraFiles?: Record<string, string>): void
  readPayload(dir: string): string
  dispose(): Promise<void>
}

function makeMockHost(options: { style: '0.4' | '0.2'; activeWork?: string[] }, home: string): Promise<MockHost> {
  const sessionsRoot = join(home, 'sessions', '--root-test--')
  mkdirSync(sessionsRoot, { recursive: true })
  mkdirSync(join(home, 'storages'), { recursive: true })

  const routes = new Map<string, Handler>()
  const calls = { archive: [] as string[], unarchive: [] as string[], deleteSession: [] as string[], externalWsSets: 0 }
  let entriesState: { entries: TrashEntry[]; thresholdRatio?: number } = { entries: [] }
  let wsState = { initialized: true, workspaceIds: [] as string[], archivedSessionIds: [] as string[] }
  let viaRegistry = false
  let activeWork = new Set(options.activeWork ?? [])
  const disposers: Array<() => void | Promise<void>> = []

  const findOnDiskSessionDir = (sessionId: string): string | undefined => {
    if (!existsSync(sessionsRoot)) return undefined
    const candidate = join(sessionsRoot, sessionId)
    return existsSync(candidate) ? candidate : undefined
  }

  const sessionDir = (sessionId: string): string => join(sessionsRoot, sessionId)
  const trashDir = (sessionId: string): string => join(home, 'dsh-delete-session-trash', sessionId)

  const setWorkspace = async (next: typeof wsState): Promise<void> => {
    if (!viaRegistry) calls.externalWsSets += 1
    wsState = next
  }

  const workspaceRegistry = {
    async archiveSession(id: string): Promise<void> {
      calls.archive.push(id)
      // DSH 0.4 refuses active sessions or unknown sessions without writing.
      if (activeWork.has(id)) {
        throw Object.assign(new Error(`session '${id}' is active`), { name: 'WorkspaceActiveSessionError' })
      }
      if (findOnDiskSessionDir(id) === undefined && !wsState.archivedSessionIds.includes(id)) {
        // Also allow known-but-archived sessions already indexed by the registry.
        if (!entriesState.entries.some((entry) => entry.sessionId === id)) {
          throw Object.assign(new Error(`cannot archive session '${id}'`), { name: 'WorkspaceUnknownSessionError' })
        }
      }
      viaRegistry = true
      try {
        if (!wsState.archivedSessionIds.includes(id)) {
          await setWorkspace({ ...wsState, archivedSessionIds: [...wsState.archivedSessionIds, id] })
        }
      } finally {
        viaRegistry = false
      }
    },
    ...(options.style === '0.4'
      ? {
          async unarchiveSession(id: string): Promise<void> {
            calls.unarchive.push(id)
            viaRegistry = true
            try {
              await setWorkspace({
                ...wsState,
                archivedSessionIds: wsState.archivedSessionIds.filter((item) => item !== id),
              })
            } finally {
              viaRegistry = false
            }
          },
          async deleteSession(id: string): Promise<string[]> {
            calls.deleteSession.push(id)
            const dir = findOnDiskSessionDir(id)
            // Mirror DSH 0.4 deleteSession on a session whose artifact was moved away:
            // sessionKnown() is false -> WorkspaceUnknownSessionError before touching anything.
            if (dir === undefined) {
              throw Object.assign(new Error(`cannot delete session '${id}'`), { name: 'WorkspaceUnknownSessionError' })
            }
            await setWorkspace({
              ...wsState,
              archivedSessionIds: wsState.archivedSessionIds.filter((item) => item !== id),
            })
            rmSync(dir, { recursive: true, force: true })
            return [id]
          },
        }
      : {}),
  }

  const ctx = {
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    on() { return () => {} },
    effect(fn: () => void | (() => void)): void {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get(name: string) {
      if (name === 'workspaceRegistry') return workspaceRegistry
      if (name === 'agentPresets') {
        return {
          defaultId: 'standard',
          serviceFor: () => undefined,
          readDocument: async () => ({ agentPreset: 'standard', content: '- id: compaction-basic\n' }),
        }
      }
      return undefined
    },
    agents: { get: () => undefined },
    webServer: {
      register(route: { path: string; handler: Handler }) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
    storageDomain: {
      async open(spec: { global: { schema: { parse(v: unknown): { entries: TrashEntry[] } } } }) {
        return {
          global: {
            get: () => entriesState,
            set: async (next: { entries: TrashEntry[]; thresholdRatio?: number }) => {
              spec.global.schema.parse(next)
              entriesState = next
            },
          },
          close: async () => {},
        }
      },
      get(name: string) {
        if (name !== 'workspace') return undefined
        return { global: { get: () => wsState, set: setWorkspace } }
      },
    },
    sessionPersistence: {
      async list() {
        if (!existsSync(sessionsRoot)) return []
        return readdirSync(sessionsRoot)
          .filter((id) => existsSync(join(sessionsRoot, id, 'session.v4.jsonl.zstd')))
          .map((id) => ({
            header: { id, cwd: '/test' },
            ...(options.style === '0.4'
              ? { location: { kind: 'jsonl', path: join(sessionsRoot, id, 'session.v4.jsonl.zstd') } }
              : {}),
          }))
      },
      locate(meta: { id: string }) {
        return { kind: 'jsonl', path: join(sessionsRoot, meta.id, 'session.v4.jsonl.zstd') }
      },
      async open(id: string, _access: string) {
        const dir = findOnDiskSessionDir(id)
        if (dir === undefined) throw new Error(`session '${id}' not found`)
        return {
          read: async () => ({ events: [] }),
          close: async () => {},
        }
      },
    },
  } as unknown as Context

  return Promise.resolve(setup(ctx)).then((dispose) => ({
    ctx,
    routes,
    calls,
    get entriesState() { return entriesState },
    get wsState() { return wsState },
    sessionDir,
    trashDir,
    writeDir(dir: string, payload: string, extraFiles: Record<string, string> = {}) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), payload, 'utf8')
      writeFileSync(join(dir, 'payload.txt'), payload, 'utf8')
      for (const [name, content] of Object.entries(extraFiles)) {
        writeFileSync(join(dir, name), content, 'utf8')
      }
    },
    writeSession(sessionId: string, payload: string) {
      const dir = sessionDir(sessionId)
      mkdirSync(dir, { recursive: true })
      this.writeDir(dir, payload)
      return dir
    },
    readPayload(dir: string) {
      return readFileSync(join(dir, 'payload.txt'), 'utf8')
    },
    async dispose() {
      await dispose()
      for (const d of disposers) await d()
    },
  }))
}

function invoke(handler: Handler, method: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  Object.assign(stream, { method })
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      payload: {} as Record<string, unknown>,
      writeHead(code: number) { this.status = code; return this },
      end(chunk?: string) {
        this.payload = chunk ? JSON.parse(chunk) as Record<string, unknown> : {}
        resolve({ status: this.status, body: this.payload })
      },
    }
    handler(stream, res).catch(reject)
  })
}

describe('trash data-safety route regressions', () => {
  const prevHome = process.env.DSH_HOME
  let home = ''
  let host: MockHost

  const boot = async (style: '0.4' | '0.2' = '0.4'): Promise<MockHost> => {
    if (host !== undefined) await host.dispose().catch(() => {})
    if (home !== '') rmSync(home, { recursive: true, force: true })
    home = mkdtempSync(join(tmpdir(), 'dsm-safety-'))
    process.env.DSH_HOME = home
    host = await makeMockHost({ style }, home)
    return host
  }

  beforeEach(async () => {
    home = ''
    host = undefined as unknown as MockHost
  })

  afterEach(async () => {
    if (host !== undefined) await host.dispose().catch(() => {})
    if (home !== '' && existsSync(home)) rmSync(home, { recursive: true, force: true })
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
  })

  it('refuses soft-delete #11 BEFORE archiving or moving and never evicts item #1 (0.4)', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!

    for (let n = 1; n <= TRASH_LIMIT; n++) {
      const id = `session-00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`
      h.writeSession(id, `PAYLOAD-${n}`)
      const r = await invoke(del, 'POST', { sessionId: id })
      expect(r.status).toBe(200)
      expect(r.body.ok).toBe(true)
    }

    const firstId = 'session-00000000-0000-0000-0000-000000000001'
    const extraId = 'session-00000000-0000-0000-0000-000000000099'
    const extraOrig = h.writeSession(extraId, 'PAYLOAD-EXTRA-11')
    const r11 = await invoke(del, 'POST', { sessionId: extraId })

    expect(r11.status).toBe(409)
    expect(r11.body).toMatchObject({ ok: false, error: 'trash-full', limit: TRASH_LIMIT })

    // Extra session untouched: still at original path, intact, NOT archived, never archived/moved.
    expect(h.readPayload(extraOrig)).toBe('PAYLOAD-EXTRA-11')
    expect(h.wsState.archivedSessionIds).not.toContain(extraId)
    expect(h.calls.archive).not.toContain(extraId)

    // Item #1 and all 10 prior records are still intact in trash.
    const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
    expect(trash.status).toBe(200)
    const entries = trash.body.entries as TrashEntry[]
    expect(entries).toHaveLength(TRASH_LIMIT)
    expect(entries.map((entry) => entry.sessionId)).toContain(firstId)
    expect(h.readPayload(h.trashDir(firstId))).toBe('PAYLOAD-1')
    for (let n = 1; n <= TRASH_LIMIT; n++) {
      const id = `session-00000000-0000-0000-0000-0000000000${String(n).padStart(2, '0')}`
      expect(h.readPayload(h.trashDir(id))).toBe(`PAYLOAD-${n}`)
    }
    // 0.4 path uses official unarchive/deleteSession only when invoked, never pokes workspace domain behind registry.
    expect(h.calls.externalWsSets).toBe(0)
  })

  it('batch soft-delete at capacity never evicts records that already succeeded in the same batch', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!

    // Pre-populate 7 trash items.
    for (let n = 1; n <= 7; n++) {
      const id = `session-00000000-0000-0000-0000-00000000010${n}`
      h.writeSession(id, `PRE-${n}`)
      expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    }

    // Simulate a batch of 5 new items through sequential single-delete requests (what UI does).
    const cleanIds = [11, 12, 13, 14, 15].map((n) => `session-00000000-0000-0000-0000-0000000000${n}`)
    const results: Array<{ status: number; body: Record<string, unknown> }> = []
    for (const id of cleanIds) {
      h.writeSession(id, `BATCH-${id}`)
      results.push(await invoke(del, 'POST', { sessionId: id }))
    }

    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 409, 409])
    for (const r of results.slice(3)) expect(r.body.error).toBe('trash-full')

    const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
    const idsInTrash = (trash.body.entries as TrashEntry[]).map((entry) => entry.sessionId).sort()
    const expectedIds = [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => `session-00000000-0000-0000-0000-00000000010${n}`),
      ...cleanIds.slice(0, 3),
    ].sort()
    expect(idsInTrash).toEqual(expectedIds)
    expect(idsInTrash).toHaveLength(TRASH_LIMIT)

    // Batch items 4 and 5 stayed in place with original data and unarchived.
    for (const id of cleanIds.slice(3)) {
      expect(h.readPayload(h.sessionDir(id))).toBe(`BATCH-${id}`)
      expect(h.wsState.archivedSessionIds).not.toContain(id)
    }
  })

  it('is atomic under concurrent soft-deletes at the capacity boundary', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    for (let n = 1; n <= 9; n++) {
      const id = `session-00000000-0000-0000-0000-00000000020${n}`
      h.writeSession(id, `PRE-${n}`)
      expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    }

    const contenders = [10, 11, 12, 13, 14].map((n) => `session-00000000-0000-0000-0000-0000000002${n}`)
    for (const id of contenders) h.writeSession(id, `RACE-${id}`)

    const outcomes = await Promise.all(contenders.map((id) => invoke(del, 'POST', { sessionId: id })))
    expect(outcomes.filter((r) => r.status === 200)).toHaveLength(1)
    expect(outcomes.filter((r) => r.status === 409 && r.body.error === 'trash-full')).toHaveLength(4)

    const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
    expect((trash.body.entries as TrashEntry[])).toHaveLength(TRASH_LIMIT)
  })

  it('restore on original-path conflict returns 409 and keeps both copies, entry and archive state', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    const restore = h.routes.get(RESTORE_ROUTE)!
    const id = 'session-00000000-0000-0000-0000-00000000c001'

    const orig = h.writeSession(id, 'TRASH-COPY-PAYLOAD')
    writeFileSync(join(orig, 'trash-only.txt'), 'only in trash', 'utf8')
    expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    expect(existsSync(orig)).toBe(false)

    // Original location gets recreated with different data (e.g. session woke or wrote anew).
    mkdirSync(orig, { recursive: true })
    writeFileSync(join(orig, 'payload.txt'), 'NEW-AT-ORIGINAL', 'utf8')
    writeFileSync(join(orig, 'original-only.txt'), 'only in original', 'utf8')

    h.calls.unarchive.length = 0
    const r = await invoke(restore, 'POST', { sessionId: id })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ ok: false, error: 'restore-conflict' })

    // Both sets of files byte-for-byte intact; trash entry still listed; session still archived.
    expect(h.readPayload(h.trashDir(id))).toBe('TRASH-COPY-PAYLOAD')
    expect(readFileSync(join(h.trashDir(id), 'trash-only.txt'), 'utf8')).toBe('only in trash')
    expect(h.readPayload(orig)).toBe('NEW-AT-ORIGINAL')
    expect(readFileSync(join(orig, 'original-only.txt'), 'utf8')).toBe('only in original')
    const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
    expect((trash.body.entries as TrashEntry[]).map((entry) => entry.sessionId)).toEqual([id])
    expect(h.wsState.archivedSessionIds).toContain(id)
    expect(h.calls.unarchive).toHaveLength(0)
    expect(h.calls.deleteSession).not.toContain(id)
  })

  it('explicit restore resolutions only run when requested by the caller', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    const restore = h.routes.get(RESTORE_ROUTE)!

    // keep-trash: replace original with trash copy.
    const idA = 'session-00000000-0000-0000-0000-00000000d00a'
    const origA = h.writeSession(idA, 'TRASH-A')
    await invoke(del, 'POST', { sessionId: idA })
    h.writeDir(origA, 'ORIGINAL-A-NEW')
    const ra = await invoke(restore, 'POST', { sessionId: idA, resolution: 'keep-trash' })
    expect(ra.status).toBe(200)
    expect(h.readPayload(origA)).toBe('TRASH-A')
    expect(existsSync(h.trashDir(idA))).toBe(false)
    expect(h.wsState.archivedSessionIds).not.toContain(idA)

    // keep-existing: discard trash copy and keep existing original.
    const idB = 'session-00000000-0000-0000-0000-00000000d00b'
    const origB = h.writeSession(idB, 'TRASH-B')
    await invoke(del, 'POST', { sessionId: idB })
    h.writeDir(origB, 'ORIGINAL-B-NEW')
    const rb = await invoke(restore, 'POST', { sessionId: idB, resolution: 'keep-existing' })
    expect(rb.status).toBe(200)
    expect(h.readPayload(origB)).toBe('ORIGINAL-B-NEW')
    expect(existsSync(h.trashDir(idB))).toBe(false)
    expect(h.wsState.archivedSessionIds).not.toContain(idB)
  })

  it('purge in conflict state discards ONLY trash copy and never deletes originalPath', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    const purge = h.routes.get(PURGE_ROUTE)!
    const id = 'session-00000000-0000-0000-0000-00000000e00f'

    const orig = h.writeSession(id, 'TRASH-COPY')
    await invoke(del, 'POST', { sessionId: id })
    h.writeDir(orig, 'SURVIVING-ORIGINAL', { 'keep-me.txt': 'precious' })

    const r = await invoke(purge, 'POST', { sessionId: id })
    expect(r.status).toBe(200)
    expect(r.body.ok).toBe(true)

    expect(existsSync(h.trashDir(id))).toBe(false)
    expect(h.readPayload(orig)).toBe('SURVIVING-ORIGINAL')
    expect(readFileSync(join(orig, 'keep-me.txt'), 'utf8')).toBe('precious')
    expect(h.wsState.archivedSessionIds).not.toContain(id)
    expect(h.calls.deleteSession).not.toContain(id)
    const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
    expect((trash.body.entries as TrashEntry[])).toHaveLength(0)
  })

  it('normal soft-delete / restore / purge still work end-to-end on 0.4 style host', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    const restore = h.routes.get(RESTORE_ROUTE)!
    const purge = h.routes.get(PURGE_ROUTE)!
    const stats = h.routes.get(STATS_ROUTE)!
    const id = 'session-00000000-0000-0000-0000-00000000f001'

    const orig = h.writeSession(id, 'HELLO-STATS')
    expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    expect(existsSync(orig)).toBe(false)
    expect((await invoke(stats, 'POST', { sessionId: id })).status).toBe(500)

    expect((await invoke(restore, 'POST', { sessionId: id })).status).toBe(200)
    expect(h.readPayload(orig)).toBe('HELLO-STATS')
    expect(h.wsState.archivedSessionIds).not.toContain(id)
    expect((await invoke(stats, 'POST', { sessionId: id })).status).toBe(200)

    expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    expect((await invoke(purge, 'POST', { sessionId: id })).status).toBe(200)
    expect(existsSync(orig)).toBe(false)
    expect(existsSync(h.trashDir(id))).toBe(false)
    expect(h.wsState.archivedSessionIds).not.toContain(id)
    expect((await invoke(purge, 'POST', { sessionId: id })).status).toBe(404)
  })

  it('keeps DSH 0.2 fallback paths working: locate + domain unarchive, full-trash and conflict guards intact', async () => {
    const h = await boot('0.2')
    const del = h.routes.get(DELETE_ROUTE)!
    const restore = h.routes.get(RESTORE_ROUTE)!
    const purge = h.routes.get(PURGE_ROUTE)!

    const id = 'session-00000000-0000-0000-0000-000000000201'
    const orig = h.writeSession(id, 'ON-0.2')
    expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    expect(h.readPayload(h.trashDir(id))).toBe('ON-0.2')

    // Restore works via domain fallback when unarchiveSession is absent.
    expect((await invoke(restore, 'POST', { sessionId: id })).status).toBe(200)
    expect(h.readPayload(orig)).toBe('ON-0.2')
    expect(h.wsState.archivedSessionIds).not.toContain(id)

    // Conflict guard works on 0.2 too.
    await invoke(del, 'POST', { sessionId: id })
    h.writeDir(orig, 'NEW-0.2')
    const conflict = await invoke(restore, 'POST', { sessionId: id })
    expect(conflict.status).toBe(409)
    expect(conflict.body.error).toBe('restore-conflict')
    expect(h.readPayload(orig)).toBe('NEW-0.2')
    expect(h.readPayload(h.trashDir(id))).toBe('ON-0.2')

    // Purge without registry.deleteSession still cleans trash copy and entry safely.
    const purgeConflict = await invoke(purge, 'POST', { sessionId: id })
    expect(purgeConflict.status).toBe(200)
    expect(existsSync(h.trashDir(id))).toBe(false)
    expect(h.readPayload(orig)).toBe('NEW-0.2')

    // Fill trash to capacity and verify #11 refusal on 0.2 path as well.
    for (let n = 1; n <= TRASH_LIMIT; n++) {
      const sid = `session-00000000-0000-0000-0000-0000000003${String(n).padStart(2, '0')}`
      h.writeSession(sid, `F-${n}`)
      expect((await invoke(del, 'POST', { sessionId: sid })).status).toBe(200)
    }
    const extra = 'session-00000000-0000-0000-0000-000000000399'
    const extraDir = h.writeSession(extra, 'EXTRA-0.2')
    const full = await invoke(del, 'POST', { sessionId: extra })
    expect(full.status).toBe(409)
    expect(full.body.error).toBe('trash-full')
    expect(h.readPayload(extraDir)).toBe('EXTRA-0.2')
    expect(h.wsState.archivedSessionIds).not.toContain(extra)
  })

  it.each(['0.4', '0.2'] as const)(
    're-delete with both trash copy and recreated original returns 409 without overwriting either (%s path)',
    async (style) => {
      const h = await boot(style)
      const del = h.routes.get(DELETE_ROUTE)!
      const restore = h.routes.get(RESTORE_ROUTE)!
      const id = 'session-00000000-0000-0000-0000-00000000a001'
      // 1. Create session A with `first copy` and soft-delete it.
      const orig = h.writeSession(id, 'first copy')
      expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
      expect(existsSync(orig)).toBe(false)
      expect(h.readPayload(h.trashDir(id))).toBe('first copy')
      // 2. Recreate the same session id at its original directory with different content.
      h.writeDir(orig, 'new copy')
      // 3. Default restore refuses with 409 and preserves both (reviewer's precondition).
      expect((await invoke(restore, 'POST', { sessionId: id })).status).toBe(409)
      // 4. Re-deleting A must now ALSO refuse with 409 and never overwrite `first copy`.
      const archiveCallsBefore = h.calls.archive.length
      const r = await invoke(del, 'POST', { sessionId: id })
      expect(r.status).toBe(409)
      expect(r.body).toMatchObject({ ok: false, error: 'trash-path-conflict' })
      expect(h.readPayload(h.trashDir(id))).toBe('first copy')
      expect(h.readPayload(orig)).toBe('new copy')
      expect(h.calls.archive.length).toBe(archiveCallsBefore)
      const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
      expect((trash.body.entries as TrashEntry[]).map((entry) => entry.sessionId)).toEqual([id])
      expect(h.wsState.archivedSessionIds).toContain(id)
    },
  )

  it.each(['0.4', '0.2'] as const)(
    're-delete with only an existing trash copy is idempotent 200 even when trash is full (%s path)',
    async (style) => {
      const h = await boot(style)
      const del = h.routes.get(DELETE_ROUTE)!
      const id = 'session-00000000-0000-0000-0000-00000000b001'
      const orig = h.writeSession(id, 'only-trash-copy')
      expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
      // Fill the remaining slots up to TRASH_LIMIT with other sessions.
      for (let n = 1; n < TRASH_LIMIT; n++) {
        const sid = `session-00000000-0000-0000-0000-0000000004${String(n).padStart(2, '0')}`
        h.writeSession(sid, `OTHER-${n}`)
        expect((await invoke(del, 'POST', { sessionId: sid })).status).toBe(200)
      }
      expect(existsSync(orig)).toBe(false)
      const archiveCallsBefore = h.calls.archive.length
      const r = await invoke(del, 'POST', { sessionId: id })
      expect(r.status).toBe(200)
      expect(r.body.ok).toBe(true)
      expect(h.readPayload(h.trashDir(id))).toBe('only-trash-copy')
      expect(h.calls.archive.length).toBe(archiveCallsBefore)
      const trash = await invoke(h.routes.get(TRASH_ROUTE)!, 'GET')
      expect((trash.body.entries as TrashEntry[])).toHaveLength(TRASH_LIMIT)
    },
  )

  it('re-delete also refuses when entry.originalPath holds files not listed by persistence', async () => {
    const h = await boot('0.4')
    const del = h.routes.get(DELETE_ROUTE)!
    const id = 'session-00000000-0000-0000-0000-00000000b0ff'
    const orig = h.writeSession(id, 'first copy')
    expect((await invoke(del, 'POST', { sessionId: id })).status).toBe(200)
    // Recreate originalPath on disk without a generation log (e.g. partial write in progress).
    mkdirSync(orig, { recursive: true })
    writeFileSync(join(orig, 'NEW_MARKER.txt'), 'unlisted new content', 'utf8')

    const r = await invoke(del, 'POST', { sessionId: id })
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('trash-path-conflict')
    expect(h.readPayload(h.trashDir(id))).toBe('first copy')
    expect(readFileSync(join(orig, 'NEW_MARKER.txt'), 'utf8')).toBe('unlisted new content')
  })
})

import { describe, expect, it } from 'vitest'

import {
  AUTO_FOLD_ROWS,
  allSelected,
  filterSessions,
  hiddenRows,
  isFoldable,
  selectableIds,
  selectedAmong,
  toggleAllSelected,
  windowRows,
} from '../src/client/session-filter.js'

interface Row {
  readonly id: string
  readonly displayTitle: string
  readonly cwd: string
}

const access = (row: Row) => ({ title: row.displayTitle, cwd: row.cwd, id: row.id })

const rows: Row[] = [
  { id: 's1', displayTitle: 'Homework review', cwd: '/root/homework' },
  { id: 's2', displayTitle: 'Deploy notes', cwd: '/root/dsh-mcp' },
  { id: 's3', displayTitle: '旅行计划', cwd: '/root/travel' },
]

describe('filterSessions', () => {
  it('keeps every row for a blank query', () => {
    expect(filterSessions(rows, '', access)).toHaveLength(3)
    expect(filterSessions(rows, '   ', access)).toHaveLength(3)
  })

  it('matches the title case-insensitively', () => {
    expect(filterSessions(rows, 'DEPLOY', access).map((row) => row.id)).toEqual(['s2'])
  })

  it('ANDs tokens across title, path and id', () => {
    expect(filterSessions(rows, 'ROOT homework', access).map((row) => row.id)).toEqual(['s1'])
    expect(filterSessions(rows, 'root', access)).toHaveLength(3)
    expect(filterSessions(rows, 's3', access).map((row) => row.id)).toEqual(['s3'])
  })

  it('matches CJK titles without splitting them', () => {
    expect(filterSessions(rows, '旅行', access).map((row) => row.id)).toEqual(['s3'])
  })

  it('returns nothing when no row matches', () => {
    expect(filterSessions(rows, 'nothing-here', access)).toEqual([])
  })
})

describe('workspace fold', () => {
  const many = Array.from({ length: AUTO_FOLD_ROWS + 2 }, (_, index) => ({ id: `r${index}` }))

  it('folds only above the threshold', () => {
    expect(isFoldable(AUTO_FOLD_ROWS)).toBe(false)
    expect(isFoldable(AUTO_FOLD_ROWS + 1)).toBe(true)
  })

  it('shows the leading rows while folded and everything once opened', () => {
    expect(windowRows(many, false)).toHaveLength(AUTO_FOLD_ROWS)
    expect(windowRows(many, true)).toHaveLength(AUTO_FOLD_ROWS + 2)
    expect(windowRows(rows, false)).toHaveLength(rows.length)
  })

  it('reports how many rows the fold hides', () => {
    expect(hiddenRows(many.length, false)).toBe(2)
    expect(hiddenRows(many.length, true)).toBe(0)
    expect(hiddenRows(rows.length, false)).toBe(0)
  })

  it('keeps the incoming order while folded', () => {
    expect(windowRows(many, false).map((row) => row.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
  })
})


describe('batch selectable ids (one set for checkbox, count, confirm and delete)', () => {
  interface Session {
    readonly id: string
    readonly running: boolean
    readonly title: string
  }
  const session = (id: string, running = false): Session => ({ id, running, title: id })
  // Six sessions in one workspace: one past the fold limit.
  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => session(id))
  const group = (rows: readonly Session[]) => [{ workspaceId: 'w1', rows }]
  const folded = selectableIds(group(six), () => false, (row) => row.running, (row) => row.id)

  it('a folded workspace exposes only the rows it renders', () => {
    expect([...folded]).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(folded.has('f')).toBe(false)
  })

  it('an expanded workspace exposes the folded rows too', () => {
    const opened = selectableIds(group(six), () => true, (row) => row.running, (row) => row.id)
    expect([...opened]).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })

  it('running rows are not selectable', () => {
    const rows = [session('a'), session('b', true), session('c')]
    const ids = selectableIds(group(rows), () => true, (row) => row.running, (row) => row.id)
    expect([...ids]).toEqual(['a', 'c'])
  })

  it('a search narrows the same set before the fold applies', () => {
    // Matches a, c, e, f → folded keeps the first five matches, so all four.
    const matched = filterSessions(six, 'a c e f', () => ({ title: '', cwd: '', id: '' }))
    expect(matched).toHaveLength(0)
    const subset = ['a', 'c', 'e', 'f'].map((id) => session(id))
    const ids = selectableIds(group(subset), () => true, (row) => row.running, (row) => row.id)
    expect([...ids]).toEqual(['a', 'c', 'e', 'f'])
  })

  it('select-all only touches the selectable set and toggles back', () => {
    const taken = toggleAllSelected(new Set<string>(), folded)
    expect([...taken]).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(allSelected(folded, taken)).toBe(true)
    const cleared = toggleAllSelected(taken, folded)
    expect(cleared.size).toBe(0)
    expect(allSelected(folded, cleared)).toBe(false)
  })

  it('a hidden selection is not counted, confirmed or deleted', () => {
    // 'f' was selected while the workspace was open, then the workspace folded
    // (or a search hid it): only the visible selection survives.
    const selected = new Set(['a', 'f'])
    expect(selectedAmong(selected, folded)).toEqual(['a'])
  })

  it('toggle-all does not drop selections that are currently hidden', () => {
    const selected = new Set(['f'])
    const next = toggleAllSelected(selected, folded)
    expect([...next]).toEqual(['f', 'a', 'b', 'c', 'd', 'e'])
    expect(selectedAmong(next, folded)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('an empty selectable set is never "all selected"', () => {
    const none = new Set<string>()
    expect(allSelected(none, new Set())).toBe(false)
    expect([...toggleAllSelected(new Set(), none)]).toEqual([])
  })
})

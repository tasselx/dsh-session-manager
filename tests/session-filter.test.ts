import { describe, expect, it } from 'vitest'

import {
  AUTO_FOLD_ROWS,
  filterSessions,
  hiddenRows,
  isFoldable,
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

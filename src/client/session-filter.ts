/**
 * Pure list logic behind the session manager UI: the search projection and the
 * per-workspace fold.
 *
 * Kept out of `index.ts` so the behaviour is checkable without a browser or
 * the DSH client packages the plugin normally imports.
 */

/** Sessions a workspace may show before it folds ("more than five" folds). */
export const AUTO_FOLD_ROWS = 5

/** What one query token is matched against. */
export interface SearchableRow {
  readonly title: string
  readonly cwd?: string | null
  readonly id: string
}

/**
 * Project rows through a query.
 *
 * A blank query keeps every row in order. Otherwise the query is split on
 * whitespace and every token must appear (AND, case-insensitive) in `title`,
 * `cwd` or `id`, so `root homework` finds the session whose path holds both.
 *
 * @param rows - candidate rows, order preserved.
 * @param query - raw user input.
 * @param access - projection from a row to its searchable fields.
 * @returns the matched rows (all of them for a blank query).
 */
export function filterSessions<Row>(
  rows: readonly Row[],
  query: string,
  access: (row: Row) => SearchableRow,
): Row[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  if (tokens.length === 0) return [...rows]
  return rows.filter((row) => {
    const { title, cwd, id } = access(row)
    const haystack = `${title}\n${cwd ?? ''}\n${id}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

/** True when a workspace holds more sessions than the fold allows. */
export function isFoldable(total: number, limit = AUTO_FOLD_ROWS): boolean {
  return total > limit
}

/**
 * Rows one workspace actually renders: everything when it is expanded (or it
 * never folded), otherwise the leading `limit` rows.
 *
 * @param rows - the workspace's rows in display order.
 * @param expanded - whether the viewer opened this workspace.
 * @param limit - rows shown while folded.
 */
export function windowRows<Row>(rows: readonly Row[], expanded: boolean, limit = AUTO_FOLD_ROWS): Row[] {
  if (expanded || rows.length <= limit) return [...rows]
  return rows.slice(0, limit)
}

/**
 * How many rows the fold currently hides, used for the "N more" affordance.
 * Zero when the workspace is expanded or was never foldable.
 */
export function hiddenRows(total: number, expanded: boolean, limit = AUTO_FOLD_ROWS): number {
  return expanded || total <= limit ? 0 : total - limit
}

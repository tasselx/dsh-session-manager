/**
 * Pure list logic behind the session manager UI: the search projection and the
 * per-workspace fold.
 *
 * Kept out of `index.ts` so the behaviour is checkable without a browser or
 * the DSH client packages the plugin normally imports.
 */
/** Sessions a workspace may show before it folds ("more than five" folds). */
export declare const AUTO_FOLD_ROWS = 5;
/** What one query token is matched against. */
export interface SearchableRow {
    readonly title: string;
    readonly cwd?: string | null;
    readonly id: string;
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
export declare function filterSessions<Row>(rows: readonly Row[], query: string, access: (row: Row) => SearchableRow): Row[];
/** True when a workspace holds more sessions than the fold allows. */
export declare function isFoldable(total: number, limit?: number): boolean;
/**
 * Rows one workspace actually renders: everything when it is expanded (or it
 * never folded), otherwise the leading `limit` rows.
 *
 * @param rows - the workspace's rows in display order.
 * @param expanded - whether the viewer opened this workspace.
 * @param limit - rows shown while folded.
 */
export declare function windowRows<Row>(rows: readonly Row[], expanded: boolean, limit?: number): Row[];
/**
 * How many rows the fold currently hides, used for the "N more" affordance.
 * Zero when the workspace is expanded or was never foldable.
 */
export declare function hiddenRows(total: number, expanded: boolean, limit?: number): number;
/** One workspace bucket as the list renders it. */
export interface SelectableGroup<Row> {
    readonly workspaceId: string;
    readonly rows: readonly Row[];
}
/**
 * The IDs a batch action may touch: the rows actually rendered (fold state
 * applied) minus rows the operator cannot act on (running, or the open one).
 *
 * ONE derivation for "what select-all means": the select-all checkbox, the
 * selected count, the confirmation text and the delete request all read this
 * set, so they cannot disagree. A folded row is not silently deleted, and a
 * search narrows all four together.
 *
 * @param groups - workspace buckets in display order.
 * @param isOpened - whether a workspace is expanded (search forces true).
 * @param isBlocked - rows that may not be selected (running / current).
 * @param idOf - row → session id.
 * @param limit - rows shown while folded.
 */
export declare function selectableIds<Row>(groups: readonly SelectableGroup<Row>[], isOpened: (workspaceId: string) => boolean, isBlocked: (row: Row) => boolean, idOf: (row: Row) => string, limit?: number): Set<string>;
/** Whether every selectable row is currently selected (false when none are). */
export declare function allSelected(selectable: ReadonlySet<string>, selected: ReadonlySet<string>): boolean;
/**
 * Toggle "select all" over `selectable` (or clear them, when all are already
 * selected). Selections that are not selectable right now are left untouched:
 * a filter or a fold must not silently drop what the operator picked earlier.
 */
export declare function toggleAllSelected(selected: ReadonlySet<string>, selectable: ReadonlySet<string>): Set<string>;
/** Selected IDs that are selectable right now, in render order. */
export declare function selectedAmong(selected: ReadonlySet<string>, selectable: ReadonlySet<string>): string[];
//# sourceMappingURL=session-filter.d.ts.map
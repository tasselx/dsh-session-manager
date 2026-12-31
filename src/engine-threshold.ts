/**
 * Writing a compaction threshold into a live engine.
 *
 * Kept in its own module so the frozen-config behaviour has a direct unit test:
 * DSH 0.3's `dsh-compaction-basic` builds its config with `deepFreeze()`, and a
 * strict-mode assignment into that object throws. The engine's `config`
 * property itself is a plain assignment, so replacing the whole object works on
 * both 0.2 and 0.3.
 */

/** The subset of a compaction engine this plugin needs to write. */
export interface CompactionEngine {
  config?: { thresholdRatio?: number } & Record<string, unknown>
}

/**
 * Install a threshold into one live engine.
 * @param engine - engine whose `config` carries `thresholdRatio`.
 * @param ratio - threshold to install.
 * @returns whether this engine now reports the requested ratio.
 */
export function setEngineThreshold(engine: unknown, ratio: number): boolean {
  const target = engine as CompactionEngine | undefined
  const current = target?.config
  if (current === null || current === undefined) return false
  if (current.thresholdRatio === ratio) return true
  try {
    target!.config = Object.freeze({ ...current, thresholdRatio: ratio })
    return true
  } catch {
    /* fall through to the in-place attempt */
  }
  try {
    current.thresholdRatio = ratio
    return !Object.isFrozen(current)
  } catch {
    return false
  }
}

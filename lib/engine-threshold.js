//#region src/engine-threshold.ts
/**
* Install a threshold into one live engine.
* @param engine - engine whose `config` carries `thresholdRatio`.
* @param ratio - threshold to install.
* @returns whether this engine now reports the requested ratio.
*/
function setEngineThreshold(engine, ratio) {
	const target = engine;
	const current = target?.config;
	if (current === null || current === void 0) return false;
	if (current.thresholdRatio === ratio) return true;
	try {
		target.config = Object.freeze({
			...current,
			thresholdRatio: ratio
		});
		return true;
	} catch {}
	try {
		current.thresholdRatio = ratio;
		return !Object.isFrozen(current);
	} catch {
		return false;
	}
}
//#endregion
export { setEngineThreshold };

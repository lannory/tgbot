// Spaces calls evenly: at most `perMinute` calls a minute, one every
// 60000 / perMinute ms. Callers reserve a slot synchronously, so concurrent
// callers queue up instead of all firing at once.
export function createRateLimiter(perMinute, { now = Date.now, sleep = defaultSleep } = {}) {
	const gapMs = 60_000 / perMinute;
	let nextAt = 0;

	return {
		// when the next call would be allowed to go out
		nextSlotAt() {
			return Math.max(nextAt, now());
		},
		async take() {
			const t = now();
			const at = Math.max(nextAt, t);
			nextAt = at + gapMs;
			if (at > t) await sleep(at - t);
		},
	};
}

function defaultSleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

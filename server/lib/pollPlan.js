// Which requests the poller sends on a tick, worked out without I/O.
//
// Searches with the same source, query and filters return the same listings,
// so they share one request: 50 users watching "iphone 15" cost one request
// per check, not 50. Prices are not filtered locally (which would let more
// searches share a request) because OLX mixes UAH and USD prices and its own
// price filter converts between them.

export function normalizeQuery(query) {
	return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function requestKey(search) {
	const num = (v) => (v == null ? '' : String(Number(v)));
	return [
		search.source,
		normalizeQuery(search.query),
		search.category_id ?? '',
		num(search.min_price),
		num(search.max_price),
		search.condition ?? '',
		search.buying_option ?? '',
		search.us_only ? '1' : '',
	].join('\u0000');
}

// Returns [{ key, source, members, priority }], most overdue first.
//
// A request goes out when at least one of its searches is due (its interval
// has passed, give or take half a tick). Searches sharing it that are at least
// halfway through their own interval ride along, so searches created at
// different times line up on the same request instead of each triggering
// their own. priority is how overdue the most overdue member is, relative to
// its interval: when the request budget can't cover everything, the searches
// that waited longest for their plan go first.
export function planPolls(searches, { lastPolledAt, intervalOf, now, tickMs }) {
	const groups = new Map();
	for (const search of searches) {
		const key = requestKey(search);
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(search);
	}

	const plans = [];
	for (const [key, candidates] of groups) {
		const due = [];
		const riders = [];
		let priority = 0;

		for (const search of candidates) {
			const interval = intervalOf(search);
			const elapsed = now - (lastPolledAt.get(search.id) ?? 0);
			if (elapsed >= interval - tickMs / 2) {
				due.push(search);
				priority = Math.max(priority, elapsed / interval);
			} else if (elapsed >= interval / 2) {
				riders.push(search);
			}
		}

		if (due.length > 0) {
			plans.push({ key, source: candidates[0].source, members: [...due, ...riders], priority });
		}
	}

	return plans.sort((a, b) => b.priority - a.priority);
}

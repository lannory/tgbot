import { listPollableSearches, hasSeen, markSeen, enqueueNotification, advanceLastItemCreatedAt } from './db.js';
import { paymentsEnabled, getCheckIntervals, baseCheckIntervalMs } from './billing/entitlements.js';
import { searchEbay } from './ebay.js';
import { searchOlx, OlxBackoffError, olxNextSlotAt, olxPaused } from './olx.js';
import { planPolls } from './lib/pollPlan.js';

const EBAY_REQUEST_DELAY_MS = 400;

// With payments enabled, plans may poll more often than the base cycle, so
// the loop ticks faster and each search waits for its own plan interval
const PLAN_TICK_MS = 15_000;
const lastPolledAt = new Map();

// OLX lists an ad in search only after moderation, which can take an hour or
// more, so a listing may surface after newer ones were already notified
const MODERATION_GRACE_MS = 3 * 60 * 60_000;

// Each source is polled in its own lane, so OLX waiting on its request budget
// never holds up eBay. A lane stops sending once the tick is over; whatever
// it didn't reach stays due and is re-prioritised on the next tick.
const LANES = {
	olx: {
		fetch: searchOlx,
		canSend: (deadline) => !olxPaused() && olxNextSlotAt() <= deadline,
		gapMs: 0,
	},
	ebay: {
		fetch: searchEbay,
		canSend: (deadline) => Date.now() <= deadline,
		gapMs: EBAY_REQUEST_DELAY_MS,
	},
};

// Unseen listings created after this moment are notified. The watermark (the
// creation date of the newest notified listing) keeps months-old promoted ads
// out; the grace window lets late-moderated listings through; and nothing
// older than the search itself counts, so a new search doesn't flood the chat.
export function notifyThreshold(search) {
	const createdAt = new Date(search.created_at).getTime();
	const watermark = new Date(search.last_item_created_at ?? search.created_at).getTime();
	return new Date(Math.max(createdAt, watermark - MODERATION_GRACE_MS));
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function tickMs() {
	return paymentsEnabled() ? Math.min(PLAN_TICK_MS, baseCheckIntervalMs()) : baseCheckIntervalMs();
}

// items must be sorted oldest first, so Telegram messages arrive in order
async function deliverNewItems(search, items) {
	const watermark = new Date(search.last_item_created_at ?? search.created_at);
	const threshold = notifyThreshold(search);
	let newWatermark = watermark;

	for (const item of items) {
		const alreadySeen = await hasSeen(search.id, item.itemId);
		if (alreadySeen) continue;

		await markSeen(search.id, item.itemId);

		const itemCreatedAt = new Date(item.itemCreationDate);
		if (Number.isNaN(itemCreatedAt.getTime()) || itemCreatedAt <= threshold) continue;

		await enqueueNotification(search.chat_id, search.id, item);
		if (itemCreatedAt > newWatermark) newWatermark = itemCreatedAt;
	}

	if (newWatermark > watermark) {
		await advanceLastItemCreatedAt(search.id, newWatermark);
	}
}

// One request to the marketplace, its listings delivered to every search in
// the group
async function pollGroup(lane, group) {
	const polledAt = Date.now();
	for (const search of group.members) lastPolledAt.set(search.id, polledAt);

	const [first] = group.members;
	let items;
	try {
		items = await lane.fetch(first, group.key);
	} catch (err) {
		// backoff is already logged once by olx.js, not on every skipped cycle
		if (!(err instanceof OlxBackoffError)) {
			console.log(`poll failed for "${first.query}" (${group.members.length} searches)`, err.message);
		}
		return;
	}

	items.sort((a, b) => new Date(a.itemCreationDate) - new Date(b.itemCreationDate));

	for (const search of group.members) {
		try {
			await deliverNewItems(search, items);
		} catch (err) {
			console.log(`delivery failed for search ${search.id} ("${search.query}")`, err.message);
		}
	}
}

async function runLane(lane, groups, deadline) {
	for (const group of groups) {
		if (!lane.canSend(deadline)) return;
		await pollGroup(lane, group);
		if (lane.gapMs) await delay(lane.gapMs);
	}
}

export async function runPollCycle({ tick = tickMs(), lanes = LANES } = {}) {
	const startedAt = Date.now();
	try {
		const searches = await listPollableSearches();

		const ids = new Set(searches.map((s) => s.id));
		for (const id of lastPolledAt.keys()) if (!ids.has(id)) lastPolledAt.delete(id);

		// with payments disabled every chat gets the base interval
		const intervals = await getCheckIntervals([...new Set(searches.map((s) => s.chat_id))]);
		const groups = planPolls(searches, {
			lastPolledAt,
			intervalOf: (s) => intervals.get(s.chat_id),
			now: startedAt,
			tickMs: tick,
		});

		const deadline = startedAt + tick;
		await Promise.all(
			Object.entries(lanes).map(([source, lane]) =>
				runLane(lane, groups.filter((g) => g.source === source), deadline)
			)
		);
	} catch (err) {
		console.log('poll cycle failed', err.message);
	}
}

// The next cycle starts a tick after the previous one started, or right away
// if it ran the whole tick — never two cycles at once
export function startPoller() {
	const tick = tickMs();
	const loop = async () => {
		const startedAt = Date.now();
		await runPollCycle({ tick });
		setTimeout(loop, Math.max(0, tick - (Date.now() - startedAt)));
	};
	loop();
}

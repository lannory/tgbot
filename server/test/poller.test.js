import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { setupTestDb, skipReason } from './helpers.js';
import { planPolls, requestKey } from '../lib/pollPlan.js';
import { createRateLimiter } from '../lib/rateLimiter.js';

const MIN = 60_000;

function search(id, overrides = {}) {
	return { id, chat_id: String(id), source: 'olx', query: 'iphone 15', min_price: null, max_price: null, condition: null, ...overrides };
}

describe('requestKey', () => {
	it('matches searches that differ only in case and spacing', () => {
		assert.equal(requestKey(search(1, { query: ' iPhone   15 ' })), requestKey(search(2)));
	});

	it('treats equal prices with a different scale as the same filter', () => {
		assert.equal(requestKey(search(1, { min_price: '100' })), requestKey(search(2, { min_price: '100.00' })));
	});

	it('separates different filters and sources', () => {
		const base = requestKey(search(1));
		assert.notEqual(requestKey(search(2, { max_price: '20000' })), base);
		assert.notEqual(requestKey(search(3, { condition: 'NEW' })), base);
		assert.notEqual(requestKey(search(4, { source: 'ebay' })), base);
	});
});

describe('planPolls', () => {
	const tickMs = 15_000;
	const intervalOf = () => 2 * MIN;

	it('sends one request for identical searches from different chats', () => {
		const plans = planPolls([search(1), search(2), search(3, { query: 'ps5' })], {
			lastPolledAt: new Map(), intervalOf, now: 10 * MIN, tickMs,
		});
		assert.equal(plans.length, 2);
		const iphone = plans.find((p) => p.members.some((s) => s.id === 1));
		assert.deepEqual(iphone.members.map((s) => s.id).sort(), [1, 2]);
	});

	it('skips a request none of whose searches are due', () => {
		const now = 10 * MIN;
		const plans = planPolls([search(1)], {
			lastPolledAt: new Map([[1, now - 30_000]]), intervalOf, now, tickMs,
		});
		assert.equal(plans.length, 0);
	});

	it('lets a search halfway through its interval ride along, but not one just polled', () => {
		const now = 10 * MIN;
		const lastPolledAt = new Map([[1, now - 2 * MIN], [2, now - 70_000], [3, now - 20_000]]);
		const [plan] = planPolls([search(1), search(2), search(3)], { lastPolledAt, intervalOf, now, tickMs });
		assert.deepEqual(plan.members.map((s) => s.id), [1, 2]);
	});

	it('puts the most overdue request first, relative to each plan interval', () => {
		const now = 10 * MIN;
		const intervals = { 1: 5 * MIN, 2: MIN };
		// search 1 waited 6 min of 5 (1.2x), search 2 waited 2 min of 1 (2x)
		const lastPolledAt = new Map([[1, now - 6 * MIN], [2, now - 2 * MIN]]);
		const plans = planPolls([search(1, { query: 'a' }), search(2, { query: 'b' })], {
			lastPolledAt, intervalOf: (s) => intervals[s.id], now, tickMs,
		});
		assert.deepEqual(plans.map((p) => p.members[0].id), [2, 1]);
	});
});

describe('createRateLimiter', () => {
	it('spaces calls evenly and reports the next free slot', async () => {
		let clock = 1_000_000;
		const slept = [];
		const limiter = createRateLimiter(30, {
			now: () => clock,
			sleep: async (ms) => { slept.push(ms); clock += ms; },
		});

		await limiter.take();
		await limiter.take();
		await limiter.take();
		assert.deepEqual(slept, [2000, 2000]);
		assert.equal(limiter.nextSlotAt(), clock + 2000);

		clock += 10_000;
		await limiter.take();
		assert.equal(slept.length, 2, 'no wait after an idle period');
	});
});

describe('runPollCycle', { skip: skipReason }, () => {
	let t;
	let poller;

	before(async () => {
		t = await setupTestDb({ PAYMENTS_ENABLED: 'false', POLL_INTERVAL_MS: '90000' });
		poller = await import('../poller.js');
	});

	after(async () => {
		await t?.cleanup();
	});

	it('fetches identical searches once and notifies every chat', async () => {
		await t.pool.query(`INSERT INTO searches (chat_id, query, source, created_at) VALUES
			('100', 'iPhone 15', 'olx', now() - interval '1 hour'),
			('200', 'iphone 15', 'olx', now() - interval '1 hour'),
			('300', 'ps5',       'olx', now() - interval '1 hour')`);

		const fetched = [];
		const fakeLane = {
			canSend: () => true,
			gapMs: 0,
			async fetch(s) {
				fetched.push(s.query.toLowerCase());
				return [{
					source: 'olx',
					itemId: `olx:${s.query.toLowerCase()}`,
					title: s.query,
					itemWebUrl: 'https://www.olx.ua/x',
					itemCreationDate: new Date().toISOString(),
				}];
			},
		};

		await poller.runPollCycle({ tick: 90_000, lanes: { olx: fakeLane } });

		assert.deepEqual(fetched.sort(), ['iphone 15', 'ps5']);
		const { rows } = await t.pool.query('SELECT chat_id FROM notifications ORDER BY chat_id');
		assert.deepEqual(rows.map((r) => r.chat_id), ['100', '200', '300']);

		// right after, nothing is due again
		await poller.runPollCycle({ tick: 90_000, lanes: { olx: fakeLane } });
		assert.equal(fetched.length, 2);
	});

	it('stops a lane once it can no longer send this tick', async () => {
		await t.pool.query(`INSERT INTO searches (chat_id, query, source) VALUES ('400', 'switch', 'olx'), ('500', 'xbox', 'olx')`);

		let sends = 0;
		const budgetOfOne = {
			canSend: () => sends < 1,
			gapMs: 0,
			async fetch() { sends++; return []; },
		};
		await poller.runPollCycle({ tick: 90_000, lanes: { olx: budgetOfOne } });
		assert.equal(sends, 1);
	});
});

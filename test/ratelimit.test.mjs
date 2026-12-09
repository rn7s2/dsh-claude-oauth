/**
 * Offline tests for DSH error normalization compatibility, Anthropic 429
 * rate-limit header parsing, shared account cooldown gating, wall-clock sleep
 * waiting, and `agent/request-error` quota recovery.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { PROVIDER_ID } from '../lib/constants.js';
import { PluginError } from '../lib/errors.js';
import { createClaudeAdapter } from '../lib/adapter.js';
import {
	NORMAL_RETRY_MAX_DELAY_MS,
	QUOTA_POLICY_KEY,
	QUOTA_WAIT_MAX_MS,
	createQuotaCooldownTracker,
	createQuotaRecoveryHandler,
	formatCooldownMessage,
	formatResetIso,
	parseRateLimitReset,
	waitUntilWallClock,
} from '../lib/ratelimit.js';

const BASE_NOW = Date.parse('2026-12-10T00:00:00Z');

/* -------------------------------------------------------------------------- */
/* PluginError DSH failure snapshot                                           */
/* -------------------------------------------------------------------------- */

test('PluginError exposes an own frozen DSH-compatible failure snapshot', () => {
	const error = new PluginError('RATE_LIMIT', 'Rate limit exceeded', {
		status: 429,
		providerRetryAfterMs: 7_200_000,
		requestId: 'req_01abc',
		ignoredExtra: 'not-part-of-LlmFailure',
	});
	const codeDesc = Object.getOwnPropertyDescriptor(error, 'code');
	const failureDesc = Object.getOwnPropertyDescriptor(error, 'failure');
	assert.equal(codeDesc?.value, 'RATE_LIMIT');
	assert.ok(failureDesc && 'value' in failureDesc);
	assert.equal(Object.isFrozen(error.failure), true);
	assert.deepEqual(error.failure, {
		message: 'Rate limit exceeded',
		code: 'RATE_LIMIT',
		status: 429,
		providerRetryAfterMs: 7_200_000,
		requestId: 'req_01abc',
	});
});

test('PluginError omits invalid optional failure fields instead of poisoning normalization', () => {
	const error = new PluginError('SERVER', 'Server failure', {
		status: 999,
		providerRetryAfterMs: -5,
		requestId: '',
	});
	assert.deepEqual(error.failure, {
		message: 'Server failure',
		code: 'SERVER',
	});
});

/* -------------------------------------------------------------------------- */
/* Header parsing                                                             */
/* -------------------------------------------------------------------------- */

test('parseRateLimitReset prefers anthropic-ratelimit-unified-reset and records claim', () => {
	const resetSec = Math.floor((BASE_NOW + 2 * 60 * 60 * 1000) / 1000);
	const headers = new Headers({
		'anthropic-ratelimit-unified-reset': String(resetSec),
		'anthropic-ratelimit-unified-representative-claim': 'five_hour',
		'retry-after': '30',
	});
	const parsed = parseRateLimitReset(headers, BASE_NOW);
	assert.deepEqual(parsed, {
		resetAtMs: resetSec * 1000,
		delayMs: 2 * 60 * 60 * 1000,
		claim: 'five_hour',
		source: 'anthropic-ratelimit-unified-reset',
	});
});

test('parseRateLimitReset falls back to 5h reset when 5h status is rejected', () => {
	const resetSec = Math.floor((BASE_NOW + 3_600_000) / 1000);
	const headers = new Headers({
		'anthropic-ratelimit-unified-5h-status': 'rejected',
		'anthropic-ratelimit-unified-5h-reset': String(resetSec),
	});
	const parsed = parseRateLimitReset(headers, BASE_NOW);
	assert.equal(parsed?.resetAtMs, resetSec * 1000);
	assert.equal(parsed?.claim, 'five_hour');
	assert.equal(parsed?.source, 'anthropic-ratelimit-unified-5h-reset');
});

test('parseRateLimitReset never confuses a rejected 7d window with the shorter 5h reset', () => {
	const reset5hSec = Math.floor((BASE_NOW + 3_600_000) / 1000);
	const reset7dSec = Math.floor((BASE_NOW + 3 * 24 * 60 * 60 * 1000) / 1000);
	const headers = new Headers({
		'anthropic-ratelimit-unified-5h-status': 'allowed',
		'anthropic-ratelimit-unified-5h-reset': String(reset5hSec),
		'anthropic-ratelimit-unified-7d-status': 'rejected',
		'anthropic-ratelimit-unified-7d-reset': String(reset7dSec),
	});
	const parsed = parseRateLimitReset(headers, BASE_NOW);
	assert.equal(parsed?.resetAtMs, reset7dSec * 1000);
	assert.equal(parsed?.claim, 'seven_day');
	assert.equal(parsed?.source, 'anthropic-ratelimit-unified-7d-reset');
});

test('parseRateLimitReset supports model-specific 7d reset headers', () => {
	const resetOpusSec = Math.floor((BASE_NOW + 48 * 60 * 60 * 1000) / 1000);
	const headers = new Headers({
		'anthropic-ratelimit-unified-representative-claim': 'seven_day_opus',
		'anthropic-ratelimit-unified-7d_opus-reset': String(resetOpusSec),
	});
	const parsed = parseRateLimitReset(headers, BASE_NOW);
	assert.equal(parsed?.resetAtMs, resetOpusSec * 1000);
	assert.equal(parsed?.claim, 'seven_day_opus');
	assert.equal(parsed?.source, 'anthropic-ratelimit-unified-7d_opus-reset');
});

test('parseRateLimitReset falls back to numeric and HTTP-date Retry-After headers', () => {
	const numeric = parseRateLimitReset(new Headers({ 'retry-after': '7999' }), BASE_NOW);
	assert.equal(numeric?.delayMs, 7_999_000);
	assert.equal(numeric?.source, 'retry-after');

	const futureDate = new Date(BASE_NOW + 90_000).toUTCString();
	const httpDate = parseRateLimitReset(new Headers({ 'retry-after': futureDate }), BASE_NOW);
	assert.equal(httpDate?.delayMs, 90_000);
	assert.equal(httpDate?.source, 'retry-after');
});

test('parseRateLimitReset ignores past or malformed reset headers', () => {
	const pastSec = Math.floor((BASE_NOW - 60_000) / 1000);
	const headers = new Headers({
		'anthropic-ratelimit-unified-reset': String(pastSec),
		'retry-after': 'not-a-date',
	});
	assert.equal(parseRateLimitReset(headers, BASE_NOW), undefined);
});

/* -------------------------------------------------------------------------- */
/* Shared cooldown tracker                                                    */
/* -------------------------------------------------------------------------- */

test('quota cooldown arms only for (10s, 6h], extends monotonically, expires, and clears', () => {
	let clock = BASE_NOW;
	const cooldown = createQuotaCooldownTracker({ now: () => clock });

	// Short burst (<= 10s) does not arm shared cooldown.
	assert.equal(cooldown.record({ resetAtMs: clock + NORMAL_RETRY_MAX_DELAY_MS, claim: 'five_hour' }), false);
	assert.equal(cooldown.active(), undefined);

	// Weekly limit (> 6h) does not arm shared cooldown.
	assert.equal(cooldown.record({ resetAtMs: clock + QUOTA_WAIT_MAX_MS + 1_000, claim: 'seven_day' }), false);
	assert.equal(cooldown.active(), undefined);

	// 2-hour 5h window arms shared cooldown.
	const reset1 = clock + 2 * 60 * 60 * 1000;
	assert.equal(cooldown.record({ resetAtMs: reset1, claim: 'five_hour', source: 'anthropic-ratelimit-unified-reset' }), true);
	assert.equal(cooldown.active()?.resetAtMs, reset1);
	assert.equal(cooldown.active()?.remainingMs, 2 * 60 * 60 * 1000);
	assert.ok(formatCooldownMessage(cooldown.active()).includes(formatResetIso(reset1)));

	// Earlier timestamp never shrinks the active window; later timestamp extends it.
	assert.equal(cooldown.record({ resetAtMs: reset1 - 60_000, claim: 'five_hour' }), true);
	assert.equal(cooldown.active()?.resetAtMs, reset1);
	const reset2 = reset1 + 60_000;
	assert.equal(cooldown.record({ resetAtMs: reset2, claim: 'five_hour' }), true);
	assert.equal(cooldown.active()?.resetAtMs, reset2);

	// Advancing clock past reset expires automatically.
	clock = reset2;
	assert.equal(cooldown.active(), undefined);

	// Re-arm and explicitly clear (e.g. logout or 2xx).
	assert.equal(cooldown.record({ resetAtMs: clock + 60_000, claim: 'five_hour' }), true);
	cooldown.clear();
	assert.equal(cooldown.active(), undefined);
});

/* -------------------------------------------------------------------------- */
/* Wall-clock wait                                                            */
/* -------------------------------------------------------------------------- */

test('waitUntilWallClock finishes promptly when wall clock jumps ahead (laptop sleep)', async () => {
	let clock = BASE_NOW;
	const target = BASE_NOW + 3 * 60 * 60 * 1000; // 3 hours away
	const controller = new AbortController();

	const waiting = waitUntilWallClock(target, controller.signal, {
		now: () => clock,
		pollMs: 10,
	});
	// Simulate macOS wake 3 hours later after a single poll tick.
	setTimeout(() => {
		clock = target + 500;
	}, 15);

	const completed = await waiting;
	assert.equal(completed, true);
});

test('waitUntilWallClock returns false immediately on abort', async () => {
	const controller = new AbortController();
	const waiting = waitUntilWallClock(BASE_NOW + 60_000, controller.signal, {
		now: () => BASE_NOW,
		pollMs: 50,
	});
	setTimeout(() => controller.abort(new Error('user cancelled')), 10);
	assert.equal(await waiting, false);
});

/* -------------------------------------------------------------------------- */
/* agent/request-error quota recovery handler                                 */
/* -------------------------------------------------------------------------- */

test('quota recovery logs llm/retry + llm/retry-started, adds 3-10s jitter, and returns retry', async () => {
	let clock = BASE_NOW;
	const cooldown = createQuotaCooldownTracker({ now: () => clock });
	const resetAtMs = BASE_NOW + 60_000;
	cooldown.record({ resetAtMs, claim: 'five_hour', source: 'anthropic-ratelimit-unified-reset' }, clock);

	const events = [];
	const session = {
		append(type, data) {
			events.push({ type, data });
		},
	};
	const handler = createQuotaRecoveryHandler({
		cooldown,
		now: () => clock,
		random: () => 0.5, // midpoint of 3..10s = 6.5s
		pollMs: 5,
		uuid: () => 'retry-uuid-1',
	});

	const controller = new AbortController();
	const failure = Object.freeze({
		message: `Rate limit reached (resets at ${formatResetIso(resetAtMs)})`,
		code: 'RATE_LIMIT',
		status: 429,
		providerRetryAfterMs: 60_000,
	});

	let delegated = 0;
	const promise = handler.handle(
		{
			agent: { session },
			turn: 4,
			step: 7,
			provider: PROVIDER_ID,
			failure,
			retryPolicy: { mode: 'normal', maxRetries: 512 },
			signal: controller.signal,
		},
		async () => {
			delegated += 1;
			return undefined;
		},
	);

	// Let llm/retry record, then advance wall clock past reset + jitter.
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(events.length, 1);
	assert.equal(events[0].type, 'llm/retry');
	assert.deepEqual(events[0].data, {
		retryId: 'retry-uuid-1',
		turn: 4,
		step: 7,
		provider: PROVIDER_ID,
		mode: 'normal',
		policyKey: QUOTA_POLICY_KEY,
		retry: 1,
		maxRetries: 512,
		delayMs: 66_500,
		failure,
	});

	clock = resetAtMs + 6_500;
	const decision = await promise;
	assert.deepEqual(decision, { kind: 'retry' });
	assert.equal(delegated, 0);
	assert.equal(events.length, 2);
	assert.deepEqual(events[1], {
		type: 'llm/retry-started',
		data: { retryId: 'retry-uuid-1', turn: 4, step: 7, retry: 1 },
	});
});

test('quota recovery correlates retryId on the same step and delegates ineligible errors', async () => {
	let clock = BASE_NOW;
	let nextId = 0;
	const events = [];
	const session = { append: (type, data) => events.push({ type, data }) };
	const handler = createQuotaRecoveryHandler({
		now: () => clock,
		random: () => 0, // +3s jitter
		pollMs: 5,
		uuid: () => `id-${++nextId}`,
	});

	// Ineligible cases delegate cleanly to next().
	const ineligible = [
		{ provider: 'deepseek', failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 60_000 } },
		{ provider: PROVIDER_ID, failure: { code: 'SERVER', providerRetryAfterMs: 60_000 } },
		{ provider: PROVIDER_ID, failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 5_000 } }, // <= 10s
		{ provider: PROVIDER_ID, failure: { code: 'RATE_LIMIT', providerRetryAfterMs: QUOTA_WAIT_MAX_MS + 1 } }, // > 6h (7d)
		{ provider: PROVIDER_ID, failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 60_000 }, retryPolicy: { mode: 'normal', maxRetries: 0 } },
	];
	for (const payload of ineligible) {
		let called = 0;
		const res = await handler.handle(
			{ agent: { session }, turn: 1, step: 1, signal: new AbortController().signal, ...payload },
			async () => {
				called += 1;
				return { kind: 'fallback' };
			},
		);
		assert.equal(called, 1);
		assert.deepEqual(res, { kind: 'fallback' });
	}
	assert.equal(events.length, 0);

	// Two quota waits on the same (turn, step) share retryId and increment retry; next step gets a fresh id.
	const runWait = async (turn, step) => {
		const p = handler.handle(
			{
				agent: { session },
				turn,
				step,
				provider: PROVIDER_ID,
				failure: { message: '429', code: 'RATE_LIMIT', providerRetryAfterMs: 20_000 },
				retryPolicy: { mode: 'normal', maxRetries: 10 },
				signal: new AbortController().signal,
			},
			async () => undefined,
		);
		clock += 25_000;
		return p;
	};
	assert.deepEqual(await runWait(2, 3), { kind: 'retry' });
	assert.deepEqual(await runWait(2, 3), { kind: 'retry' });
	assert.deepEqual(await runWait(2, 4), { kind: 'retry' });

	const retryEvents = events.filter((e) => e.type === 'llm/retry');
	assert.equal(retryEvents.length, 3);
	assert.equal(retryEvents[0].data.retryId, 'id-1');
	assert.equal(retryEvents[0].data.retry, 1);
	assert.equal(retryEvents[1].data.retryId, 'id-1');
	assert.equal(retryEvents[1].data.retry, 2);
	assert.equal(retryEvents[2].data.retryId, 'id-2');
	assert.equal(retryEvents[2].data.retry, 1);
});

test('quota recovery stops cleanly on user abort or plugin dispose without retry-started', async () => {
	const events = [];
	const session = { append: (type, data) => events.push({ type, data }) };
	const handler = createQuotaRecoveryHandler({ now: () => BASE_NOW, pollMs: 20 });

	const userAbort = new AbortController();
	const p1 = handler.handle(
		{
			agent: { session },
			turn: 1,
			step: 1,
			provider: PROVIDER_ID,
			failure: { message: '429', code: 'RATE_LIMIT', providerRetryAfterMs: 120_000 },
			retryPolicy: { mode: 'normal', maxRetries: 10 },
			signal: userAbort.signal,
		},
		async () => undefined,
	);
	setTimeout(() => userAbort.abort(new Error('stop')), 10);
	assert.equal(await p1, undefined);
	assert.deepEqual(events.map((e) => e.type), ['llm/retry']);

	const p2 = handler.handle(
		{
			agent: { session },
			turn: 1,
			step: 2,
			provider: PROVIDER_ID,
			failure: { message: '429', code: 'RATE_LIMIT', providerRetryAfterMs: 120_000 },
			retryPolicy: { mode: 'normal', maxRetries: 10 },
			signal: new AbortController().signal,
		},
		async () => undefined,
	);
	await handler.dispose();
	assert.equal(await p2, undefined);
	assert.deepEqual(events.map((e) => e.type), ['llm/retry', 'llm/retry']);
});

/* -------------------------------------------------------------------------- */
/* End-to-end adapter + shared cooldown gate across main & subagent           */
/* -------------------------------------------------------------------------- */

test('adapter parses 429 reset headers, gates concurrent turns locally with zero extra HTTP calls, and resumes after reset', async (t) => {
	let clock = BASE_NOW;
	const resetAtMs = BASE_NOW + 2 * 60 * 60 * 1000;
	const resetSec = Math.floor(resetAtMs / 1000);
	let httpHits = 0;

	const server = createServer((req, res) => {
		httpHits += 1;
		req.resume();
		if (httpHits === 1) {
			res.writeHead(429, {
				'content-type': 'application/json',
				'request-id': 'req_429_quota',
				'anthropic-ratelimit-unified-reset': String(resetSec),
				'anthropic-ratelimit-unified-representative-claim': 'five_hour',
				'retry-after': '7200',
			});
			res.end(JSON.stringify({
				type: 'error',
				error: { type: 'rate_limit_error', message: "This request would exceed your account's rate limit." },
			}));
			return;
		}
		res.writeHead(200, { 'content-type': 'text/event-stream' });
		res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_ok","model":"claude-sonnet-5","usage":{"input_tokens":10,"output_tokens":0}}}\n\n');
		res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
		res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Resumed!"}}\n\n');
		res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
		res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n');
		res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
		res.end();
	});

	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const { port } = server.address();

	const cooldown = createQuotaCooldownTracker({ now: () => clock });
	const adapter = createClaudeAdapter({
		getModels: () => [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 1_000_000, maxTokens: 128_000, input: ['text'] }],
		getAccessToken: async () => 'sk-ant-oat01-test-token',
		getAttachments: () => undefined,
		quotaCooldown: cooldown,
		__apiBaseUrl: `http://127.0.0.1:${port}`,
		__now: () => clock,
	});

	const callOptions = (sessionId) => ({
		provider: PROVIDER_ID,
		model: 'claude-sonnet-5',
		sessionId,
		messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'Continue work' }] }],
	});

	// 1. Main session hits real 429: carries DSH failure snapshot + arms shared cooldown.
	let mainError;
	try {
		for await (const _chunk of adapter.stream(callOptions('main-session'))) {
			// expected throw
		}
	} catch (error) {
		mainError = error;
	}
	assert.ok(mainError instanceof PluginError);
	assert.equal(mainError.code, 'RATE_LIMIT');
	assert.equal(mainError.failure?.code, 'RATE_LIMIT');
	assert.equal(mainError.failure?.status, 429);
	assert.equal(mainError.failure?.requestId, 'req_429_quota');
	assert.equal(mainError.failure?.providerRetryAfterMs, 2 * 60 * 60 * 1000);
	assert.ok(mainError.message.includes(formatResetIso(resetAtMs)));
	assert.equal(httpHits, 1);

	// 2. 15 seconds later, subagent attempts a turn: blocked locally with ZERO HTTP hit!
	clock += 15_000;
	let subError;
	try {
		for await (const _chunk of adapter.stream(callOptions('subagent-device-2'))) {
			// expected throw
		}
	} catch (error) {
		subError = error;
	}
	assert.ok(subError instanceof PluginError);
	assert.equal(subError.code, 'RATE_LIMIT');
	assert.equal(subError.failure?.code, 'RATE_LIMIT');
	assert.equal(subError.failure?.providerRetryAfterMs, 2 * 60 * 60 * 1000 - 15_000);
	assert.equal(httpHits, 1); // ZERO extra 429s!

	// 3. After the reset instant, the next request hits the server and succeeds cleanly.
	clock = resetAtMs + 5_000;
	const chunks = [];
	for await (const chunk of adapter.stream(callOptions('main-session'))) {
		chunks.push(chunk);
	}
	assert.equal(httpHits, 2);
	assert.equal(chunks.some((c) => c.type === 'text-delta' && c.text === 'Resumed!'), true);
	assert.equal(cooldown.active(clock), undefined);
});

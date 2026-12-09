/**
 * Quota rate-limit handling for the Claude Code OAuth route.
 *
 * Anthropic's subscription endpoint reports rolling 5-hour (and 7-day) quota
 * resets through `anthropic-ratelimit-unified-*` response headers and
 * `Retry-After`. DSH's built-in `dsh-llm-retry` only waits up to the route's
 * normal `maxDelayMs` (10 s) so transient retries stay snappy; anything longer
 * falls through the `agent/request-error` waterfall.
 *
 * This module owns three cooperating pieces:
 *  1. {@link parseRateLimitReset} — extracts the wall-clock reset timestamp
 *     from Anthropic 429 headers.
 *  2. {@link createQuotaCooldownTracker} — shares an active account-level
 *     reset deadline across the main session and every concurrent subagent so
 *     later turns fail locally with zero extra HTTP 429 traffic.
 *  3. {@link createQuotaRecoveryHandler} — intercepts waitable quota 429s on
 *     `agent/request-error`, records standard `llm/retry` / `llm/retry-started`
 *     session events (giving the Chat UI its native live countdown), waits on
 *     wall-clock polling (accurate across laptop sleep and cancellable at any
 *     moment), adds small resume jitter to avoid thundering herds, and returns
 *     `{ kind: 'retry' }` to continue the turn seamlessly.
 */

import { randomUUID } from 'node:crypto';
import { PROVIDER_ID } from './constants.js';

/** Matches the adapter's normal retry-policy ceiling; delays above this are quota waits. */
export const NORMAL_RETRY_MAX_DELAY_MS = 10_000;
/** Longest quota reset waited automatically: 6 hours (covers 5-hour windows, fails fast on 7-day limits). */
export const QUOTA_WAIT_MAX_MS = 6 * 60 * 60 * 1000;
/** Inclusive random jitter range added after the reported reset instant before resuming. */
export const QUOTA_RESUME_JITTER_MIN_MS = 3_000;
export const QUOTA_RESUME_JITTER_MAX_MS = 10_000;
/** Wall-clock check interval so system sleep never delays resume past the reset instant. */
export const QUOTA_WAIT_POLL_MS = 15_000;
/** Node `setTimeout` and DSH `llm/retry` `delayMs` upper bound. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Distinct policyKey so quota waits never pollute `dsh-llm-retry`'s transient retry counter. */
export const QUOTA_POLICY_KEY = 'claude-oauth:quota-wait';

function nonEmptyTrimmed(value) {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Case-insensitive header lookup accepting both Fetch `Headers` and plain objects. */
function readHeader(headers, name) {
	if (headers === undefined || headers === null) return undefined;
	if (typeof headers.get === 'function') return nonEmptyTrimmed(headers.get(name));
	if (typeof headers === 'object') {
		const target = name.toLowerCase();
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() === target) {
				return Array.isArray(value) ? nonEmptyTrimmed(value[0]) : nonEmptyTrimmed(String(value));
			}
		}
	}
	return undefined;
}

/** Parse a Unix epoch-seconds header value into a future wall-clock millisecond timestamp. */
function parseEpochSeconds(raw, nowMs) {
	if (raw === undefined || !/^\d+(?:\.\d+)?$/u.test(raw)) return undefined;
	const seconds = Number(raw);
	if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
	const resetAtMs = Math.ceil(seconds * 1000);
	return resetAtMs > nowMs ? resetAtMs : undefined;
}

/** Parse a standard HTTP `Retry-After` header (delta-seconds or HTTP-date). */
function parseRetryAfterHeader(raw, nowMs) {
	if (raw === undefined) return undefined;
	if (/^\d+(?:\.\d+)?$/u.test(raw)) {
		const seconds = Number(raw);
		if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
		const delayMs = Math.ceil(seconds * 1000);
		return delayMs > 0 ? nowMs + delayMs : undefined;
	}
	const parsedDateMs = Date.parse(raw);
	if (Number.isFinite(parsedDateMs) && parsedDateMs > nowMs) return parsedDateMs;
	return undefined;
}

/** Format a wall-clock millisecond timestamp as a concise UTC ISO string (`YYYY-MM-DDTHH:MM:SSZ`). */
export function formatResetIso(resetAtMs) {
	return new Date(resetAtMs).toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

/** Human-readable label for a recognized Anthropic unified claim. */
function claimLabel(claim) {
	if (claim === 'five_hour') return '5-hour quota';
	if (claim === 'seven_day') return '7-day quota';
	if (typeof claim === 'string' && claim.startsWith('seven_day_')) return `7-day quota (${claim.slice('seven_day_'.length)})`;
	return undefined;
}

/**
 * Extract the quota reset time from an HTTP 429 response's headers.
 *
 * Precedence:
 *  1. `anthropic-ratelimit-unified-reset` (authoritative active blocking window epoch)
 *  2. Window-specific unified reset matching the rejected claim (`5h` or `7d`)
 *  3. `retry-after` (delta-seconds or HTTP-date)
 *  4. `anthropic-ratelimit-unified-5h-reset` as a last fallback when 7d is not rejected
 *
 * @param {Headers | Record<string, string> | undefined} headers
 * @param {number} [nowMs]
 * @returns {{ resetAtMs: number, delayMs: number, claim: string | undefined, source: string } | undefined}
 */
export function parseRateLimitReset(headers, nowMs = Date.now()) {
	if (headers === undefined || headers === null || !Number.isFinite(nowMs)) return undefined;

	const fiveHourStatus = readHeader(headers, 'anthropic-ratelimit-unified-5h-status')?.toLowerCase();
	const sevenDayStatus = readHeader(headers, 'anthropic-ratelimit-unified-7d-status')?.toLowerCase();
	let claim = readHeader(headers, 'anthropic-ratelimit-unified-representative-claim')?.toLowerCase();
	if (claim === undefined) {
		if (fiveHourStatus === 'rejected') claim = 'five_hour';
		else if (sevenDayStatus === 'rejected') claim = 'seven_day';
	}

	const unifiedReset = parseEpochSeconds(readHeader(headers, 'anthropic-ratelimit-unified-reset'), nowMs);
	if (unifiedReset !== undefined) {
		return {
			resetAtMs: unifiedReset,
			delayMs: unifiedReset - nowMs,
			claim,
			source: 'anthropic-ratelimit-unified-reset',
		};
	}

	if (claim === 'five_hour' || fiveHourStatus === 'rejected') {
		const reset5h = parseEpochSeconds(readHeader(headers, 'anthropic-ratelimit-unified-5h-reset'), nowMs);
		if (reset5h !== undefined) {
			return {
				resetAtMs: reset5h,
				delayMs: reset5h - nowMs,
				claim: claim ?? 'five_hour',
				source: 'anthropic-ratelimit-unified-5h-reset',
			};
		}
	} else if (claim?.startsWith('seven_day') || sevenDayStatus === 'rejected') {
		const specificKey = claim !== undefined && claim.startsWith('seven_day_')
			? `anthropic-ratelimit-unified-7d_${claim.slice('seven_day_'.length)}-reset`
			: undefined;
		const specificReset = specificKey === undefined
			? undefined
			: parseEpochSeconds(readHeader(headers, specificKey), nowMs);
		if (specificReset !== undefined) {
			return {
				resetAtMs: specificReset,
				delayMs: specificReset - nowMs,
				claim,
				source: specificKey,
			};
		}
		const reset7d = parseEpochSeconds(readHeader(headers, 'anthropic-ratelimit-unified-7d-reset'), nowMs);
		if (reset7d !== undefined) {
			return {
				resetAtMs: reset7d,
				delayMs: reset7d - nowMs,
				claim: claim ?? 'seven_day',
				source: 'anthropic-ratelimit-unified-7d-reset',
			};
		}
	}

	const retryAfter = parseRetryAfterHeader(readHeader(headers, 'retry-after'), nowMs);
	if (retryAfter !== undefined) {
		return {
			resetAtMs: retryAfter,
			delayMs: retryAfter - nowMs,
			claim,
			source: 'retry-after',
		};
	}

	if (sevenDayStatus !== 'rejected' && !claim?.startsWith('seven_day')) {
		const fallback5h = parseEpochSeconds(readHeader(headers, 'anthropic-ratelimit-unified-5h-reset'), nowMs);
		if (fallback5h !== undefined) {
			return {
				resetAtMs: fallback5h,
				delayMs: fallback5h - nowMs,
				claim: claim ?? 'five_hour',
				source: 'anthropic-ratelimit-unified-5h-reset',
			};
		}
	}

	return undefined;
}

/**
 * Shared account-level cooldown state across the main session and every
 * concurrent subagent. Only waitable quota windows (`> 10 s` and `<= 6 h`) arm
 * the gate; short bursts use normal retry, and multi-day weekly caps fail fast
 * without locally locking the account.
 */
export function createQuotaCooldownTracker(options = {}) {
	const now = typeof options.now === 'function' ? options.now : Date.now;
	const maxNormalDelayMs = Number.isFinite(options.maxNormalDelayMs)
		? options.maxNormalDelayMs
		: NORMAL_RETRY_MAX_DELAY_MS;
	const maxWaitMs = Number.isFinite(options.maxWaitMs)
		? options.maxWaitMs
		: QUOTA_WAIT_MAX_MS;

	let state = { resetAtMs: 0, claim: undefined, source: undefined };

	return {
		/** Record one observed 429 reset; extends monotonically when eligible. */
		record(rateLimit, nowMs = now()) {
			if (rateLimit === undefined || rateLimit === null) return false;
			const resetAtMs = rateLimit.resetAtMs;
			if (!Number.isFinite(resetAtMs) || resetAtMs <= nowMs) return false;
			const delayMs = resetAtMs - nowMs;
			if (delayMs <= maxNormalDelayMs || delayMs > maxWaitMs) return false;
			if (resetAtMs > state.resetAtMs) {
				state = {
					resetAtMs,
					claim: rateLimit.claim,
					source: rateLimit.source,
				};
			}
			return true;
		},

		/** Active cooldown snapshot, or `undefined` once the reset instant has passed. */
		active(nowMs = now()) {
			if (state.resetAtMs <= nowMs) {
				if (state.resetAtMs > 0) state = { resetAtMs: 0, claim: undefined, source: undefined };
				return undefined;
			}
			return {
				resetAtMs: state.resetAtMs,
				remainingMs: state.resetAtMs - nowMs,
				claim: state.claim,
				source: state.source,
			};
		},

		/** Clear any active cooldown (on logout, login/account change, or a 2xx response). */
		clear() {
			state = { resetAtMs: 0, claim: undefined, source: undefined };
		},
	};
}

/** Format a safe user-facing message when a request is gated locally by an active cooldown. */
export function formatCooldownMessage(cooldown) {
	const label = claimLabel(cooldown?.claim);
	const scope = label === undefined ? 'Claude account rate limit active' : `Claude account ${label} reached`;
	const resets = Number.isFinite(cooldown?.resetAtMs) ? ` (resets at ${formatResetIso(cooldown.resetAtMs)})` : '';
	return `${scope}; pausing locally without sending a request${resets}`;
}

/**
 * Wait until `now() >= targetMs`, waking periodically so system sleep cannot
 * stall a long cooldown past the real reset timestamp. Returns `true` when the
 * target instant is reached and `false` if `signal` aborts first.
 */
export function waitUntilWallClock(targetMs, signal, options = {}) {
	const now = typeof options.now === 'function' ? options.now : Date.now;
	const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0
		? Math.min(options.pollMs, MAX_TIMER_DELAY_MS)
		: QUOTA_WAIT_POLL_MS;

	if (signal?.aborted === true) return Promise.resolve(false);
	if (targetMs <= now()) return Promise.resolve(true);

	return new Promise((resolve) => {
		let timer;
		let settled = false;

		const finish = (completed) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(completed);
		};

		const onAbort = () => finish(false);

		const schedule = () => {
			if (settled) return;
			if (signal?.aborted === true) {
				finish(false);
				return;
			}
			const remaining = targetMs - now();
			if (remaining <= 0) {
				finish(true);
				return;
			}
			timer = setTimeout(schedule, Math.min(remaining, pollMs));
		};

		signal?.addEventListener('abort', onAbort, { once: true });
		schedule();
	});
}

/**
 * Build the `agent/request-error` waterfall listener that turns waitable
 * Claude quota 429 failures into durable `llm/retry` countdown waits.
 */
export function createQuotaRecoveryHandler(options = {}) {
	const providerId = typeof options.providerId === 'string' && options.providerId.length > 0
		? options.providerId
		: PROVIDER_ID;
	const cooldown = options.cooldown;
	const maxNormalDelayMs = Number.isFinite(options.maxNormalDelayMs)
		? options.maxNormalDelayMs
		: NORMAL_RETRY_MAX_DELAY_MS;
	const maxWaitMs = Number.isFinite(options.maxWaitMs)
		? options.maxWaitMs
		: QUOTA_WAIT_MAX_MS;
	const jitterMinMs = Number.isFinite(options.jitterMinMs) && options.jitterMinMs >= 0
		? options.jitterMinMs
		: QUOTA_RESUME_JITTER_MIN_MS;
	const jitterMaxMs = Number.isFinite(options.jitterMaxMs) && options.jitterMaxMs >= jitterMinMs
		? options.jitterMaxMs
		: Math.max(jitterMinMs, QUOTA_RESUME_JITTER_MAX_MS);
	const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0
		? options.pollMs
		: QUOTA_WAIT_POLL_MS;
	const now = typeof options.now === 'function' ? options.now : Date.now;
	const random = typeof options.random === 'function' ? options.random : Math.random;
	const uuid = typeof options.uuid === 'function' ? options.uuid : randomUUID;

	const lifetime = new AbortController();
	const active = new Set();
	/** Per-session `(turn, step)` retry counter so `retryId` stays correlated in the UI. */
	const stepRetries = new WeakMap();

	function nextStepRetry(session, turn, step, policy) {
		const existing = session !== undefined && session !== null ? stepRetries.get(session) : undefined;
		const sameStep = existing !== undefined && existing.turn === turn && existing.step === step;
		const retry = sameStep ? existing.retry + 1 : 1;
		const retryId = sameStep ? existing.retryId : uuid();
		if (policy?.mode === 'normal' && retry > policy.maxRetries) return undefined;
		const record = { turn, step, retryId, retry };
		if (session !== undefined && session !== null) stepRetries.set(session, record);
		return record;
	}

	async function recover(payload, next) {
		if (lifetime.signal.aborted) return undefined;
		const { agent, turn, step, provider, failure, retryPolicy: policy, signal } = payload ?? {};
		if (provider !== providerId) return next();
		if (failure?.code !== 'RATE_LIMIT') return next();
		if (policy?.mode === 'normal' && policy.maxRetries === 0) return next();

		const retryAfterMs = failure.providerRetryAfterMs;
		if (!Number.isFinite(retryAfterMs) || retryAfterMs <= maxNormalDelayMs || retryAfterMs > maxWaitMs) {
			return next();
		}

		if (signal?.aborted === true || lifetime.signal.aborted) return undefined;

		const nowMs = now();
		const activeCooldown = cooldown?.active(nowMs);
		const baseResetAtMs = activeCooldown !== undefined
			? Math.max(activeCooldown.resetAtMs, nowMs + retryAfterMs)
			: nowMs + retryAfterMs;
		if (baseResetAtMs - nowMs > maxWaitMs) return next();

		const entry = nextStepRetry(agent?.session, turn, step, policy);
		if (entry === undefined) return next();

		const sample = random();
		const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
		const jitterMs = Math.round(jitterMinMs + unit * (jitterMaxMs - jitterMinMs));
		const targetMs = baseResetAtMs + jitterMs;
		const totalDelayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1, targetMs - nowMs));

		const fusedSignal = signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal]);
		const append = typeof agent?.session?.append === 'function' ? agent.session.append.bind(agent.session) : undefined;
		if (append !== undefined) {
			const eventData = policy?.mode === 'always'
				? {
					retryId: entry.retryId,
					turn,
					step,
					provider,
					mode: 'always',
					policyKey: QUOTA_POLICY_KEY,
					retry: entry.retry,
					delayMs: totalDelayMs,
					failure,
				}
				: {
					retryId: entry.retryId,
					turn,
					step,
					provider,
					mode: 'normal',
					policyKey: QUOTA_POLICY_KEY,
					retry: entry.retry,
					maxRetries: policy?.mode === 'normal' ? policy.maxRetries : Math.max(1, entry.retry),
					delayMs: totalDelayMs,
					failure,
				};
			append('llm/retry', eventData);
		}

		const completed = await waitUntilWallClock(targetMs, fusedSignal, { now, pollMs });
		if (!completed || fusedSignal.aborted) return undefined;

		append?.('llm/retry-started', {
			retryId: entry.retryId,
			turn,
			step,
			retry: entry.retry,
		});
		return { kind: 'retry' };
	}

	function handle(payload, next) {
		if (lifetime.signal.aborted) return Promise.resolve(undefined);
		const operation = recover(payload, next);
		const tracked = operation.finally(() => active.delete(tracked));
		active.add(tracked);
		return tracked;
	}

	async function dispose() {
		lifetime.abort(new Error('claude-oauth quota recovery disposed'));
		await Promise.allSettled([...active]);
	}

	return { handle, dispose };
}

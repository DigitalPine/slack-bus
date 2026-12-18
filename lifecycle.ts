// Pure subscription/session lifecycle helpers — TTL expiry and idle reaping.
//
// This is the load-bearing logic from v0.6.0 (per-sub TTLs + idle session
// reaper, motivated by DIG-203: Claude Code never sends MCP DELETE, so the
// transport's onsessionclosed never fires and sessions would leak forever).
// Kept pure and side-effect-light so it's unit-testable without booting the
// daemon — `now` is injectable everywhere to make time deterministic in tests.

export function threadKey(channel: string, ts: string): string {
	return `${channel}:${ts}`;
}

// Convert an optional `ttl_seconds` tool parameter into an absolute expiresAt
// timestamp. Returns null for session-lifetime (omitted, non-number, or
// non-positive). Absolute, not sliding — the deadline is fixed at subscribe
// time and does not extend on activity.
export function ttlToExpiresAt(
	ttlSeconds: unknown,
	now: number = Date.now(),
): number | null {
	if (
		typeof ttlSeconds !== "number" ||
		!Number.isFinite(ttlSeconds) ||
		ttlSeconds <= 0
	) {
		return null;
	}
	return now + Math.floor(ttlSeconds * 1000);
}

// A null expiresAt means session-lifetime (never expires on its own).
export function isExpired(
	expiresAt: number | null,
	now: number = Date.now(),
): boolean {
	return expiresAt !== null && expiresAt <= now;
}

// True if the sub key exists AND is not expired. Routing uses this to skip
// expired subs that the reaper hasn't swept yet.
export function hasActiveSub(
	map: Map<string, number | null>,
	key: string,
	now: number = Date.now(),
): boolean {
	if (!map.has(key)) return false;
	return !isExpired(map.get(key)!, now);
}

// Mutates `map`: deletes every expired entry, returns the count dropped.
// (Deleting during Map for...of is safe — already-visited/current keys are
// handled by the spec.)
export function pruneExpiredSubs(
	map: Map<string, number | null>,
	now: number = Date.now(),
): number {
	let dropped = 0;
	for (const [k, exp] of map) {
		if (isExpired(exp, now)) {
			map.delete(k);
			dropped++;
		}
	}
	return dropped;
}

// A session is idle-reapable when it hasn't been seen for longer than the
// configured window. lastSeen is bumped on every HTTP request routed to it.
export function isIdleExpired(
	lastSeen: number,
	idleReapMs: number,
	now: number = Date.now(),
): boolean {
	return now - lastSeen > idleReapMs;
}

// Human-readable idle duration for the reap log line: seconds under an hour,
// one-decimal hours above.
export function formatIdle(idleMs: number): string {
	return idleMs < 3_600_000
		? `${Math.floor(idleMs / 1000)}s`
		: `${(idleMs / 3_600_000).toFixed(1)}h`;
}

// ─── Default channel subscriptions (SLACK_BUS_DEFAULT_CHANNELS) ───────────────
//
// Subscriptions are per-session and in-memory, so a client that restarts (a new
// `initialize`, hence a new sid) comes back with none — and nothing prompts the
// agent to re-subscribe, so the session is connected but deaf. Default channels
// close that gap at the bus: every session is subscribed to them from the moment
// it exists, with no tool call from the client.

// Channel (C…), legacy private group (G…) or DM (D…) conversation IDs.
const CHANNEL_ID_RE = /^[CGD][A-Z0-9]{2,}$/;

// Parse the env value: IDs separated by commas and/or whitespace. Order is
// preserved and duplicates dropped. Anything that isn't a conversation ID (a
// `#name`, a typo) is returned in `invalid` so the caller can warn instead of
// silently subscribing to a key that can never match an inbound event.
export function parseDefaultChannels(raw: string | undefined): {
	channels: string[];
	invalid: string[];
} {
	const channels: string[] = [];
	const invalid: string[] = [];
	for (const token of (raw ?? "").split(/[\s,]+/)) {
		if (!token) continue;
		const list = CHANNEL_ID_RE.test(token) ? channels : invalid;
		if (!list.includes(token)) list.push(token);
	}
	return { channels, invalid };
}

// Mutates `map`: ensures every default channel has a session-lifetime sub.
// A missing entry is added; a TTL'd entry is upgraded to lifetime (the default
// outlives any bounded window the session asked for). Returns how many entries
// were added or upgraded.
export function seedDefaultChannels(
	map: Map<string, number | null>,
	defaults: readonly string[],
): number {
	let changed = 0;
	for (const id of defaults) {
		if (map.has(id) && map.get(id) === null) continue;
		map.set(id, null);
		changed++;
	}
	return changed;
}

/**
 * Planning the update batch for a poll.
 *
 * The only plan worth computing is the one for a full enumeration: it says which
 * indexed documents the API no longer has. Everything else is a straight
 * streaming of upserts, which `index.ts` does without collecting a list.
 */

import { del, type DocUpdate } from '@gety-ai/connector-sdk';

/** Below this many known ids, a short enumeration is not yet suspicious. */
export const DRIFT_MIN_KNOWN = 20;

/**
 * A full enumeration returning less than this share of the index means the API
 * or the token is broken, not that the user deleted most of their library.
 */
export const DRIFT_RATIO = 0.5;

/**
 * How many suspicious enumerations in a row turn into a confirmed mass
 * deletion.
 *
 * The guard above cannot tell "the API truncated this answer" from "the user
 * deleted half the library", and a guard that never gives in would leave those
 * documents in the index forever while re-walking the whole library every hour.
 * Three consecutive checks is long enough for a real outage to heal and short
 * enough that a deliberate cleanup converges.
 */
export const MAX_CONFIRMED_COLLAPSES = 3;

export type ReconcilePlan = {
	/** Every known id the enumeration did not contain, confirmed or not. */
	missing: string[];
	/**
	 * True when the enumeration looked truncated and the caller must not apply
	 * `missing`. A caller with an explicit override may ignore this flag.
	 */
	collapsed: boolean;
	/** Suspicious enumerations in a row, this one included. */
	consecutiveCollapses: number;
	/** How many deletes the enumeration would apply. */
	missingCount: number;
	knownCount: number;
	seenCount: number;
};

export function deletesFor(ids: Iterable<string>): DocUpdate[] {
	return [...ids].map((id) => del(id));
}

/**
 * Decides which known documents a full enumeration says are gone.
 *
 * `missing` always lists every id the walk did not return: the caller decides
 * whether to act on it, so a forced check can still delete without the plan
 * having to know about the override.
 *
 * The guard is one-sided: a truncated enumeration is withheld for
 * `MAX_CONFIRMED_COLLAPSES` checks, but a genuine deletion that shrinks the
 * library by a few documents still passes, because the walk covers most of the
 * index. After the confirmation threshold the deletions are applied: three
 * identical truncated answers are much more likely to be real deletions than
 * three identically broken responses.
 */
export function planReconcile(
	known: Iterable<string>,
	seen: Iterable<string>,
	previousCollapses = 0,
	minKnown = DRIFT_MIN_KNOWN,
	ratio = DRIFT_RATIO,
): ReconcilePlan {
	const knownIds = [...known];
	const seenIds = new Set(seen);
	const missing = knownIds.filter((id) => !seenIds.has(id));
	const looksTruncated = knownIds.length >= minKnown &&
		seenIds.size < knownIds.length * ratio;
	const consecutiveCollapses = looksTruncated
		? Math.max(0, Math.floor(previousCollapses)) + 1
		: 0;
	return {
		missing,
		collapsed: looksTruncated &&
			consecutiveCollapses < MAX_CONFIRMED_COLLAPSES,
		consecutiveCollapses,
		missingCount: missing.length,
		knownCount: knownIds.length,
		seenCount: seenIds.size,
	};
}

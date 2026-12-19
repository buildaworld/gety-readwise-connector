/**
 * Gety connector for Readwise Reader.
 *
 * The whole connector is one `poll()` that decides what changed since the last
 * poll and streams the result to Gety page by page. The work behind that is
 * split into small modules so each rule has one home:
 *
 * - `config.ts` reads and coerces the settings, and derives the signatures that
 *   say when the stored index has to be rebuilt.
 * - `readwise.ts` talks to the API: throttling, retries, pagination.
 * - `docs.ts` turns a Reader document into a Gety document.
 * - `plan.ts` decides which documents a full enumeration says are gone.
 * - `state.ts` reads back what the previous poll persisted.
 */

import {
	Connector,
	type DocUpdate,
	type PollResult,
	upsert,
	type WireDoc,
} from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import {
	contentSignature,
	type Options,
	readOptions,
	scopeSignature,
} from './config.ts';
import {
	buildBookHighlight,
	buildDoc,
	documentKind,
	idOf,
	isInScope,
	type ParentInfo,
	ulidIn,
} from './docs.ts';
import { deletesFor, MAX_CONFIRMED_COLLAPSES, planReconcile } from './plan.ts';
import {
	createRateLimiter,
	DEFAULT_LIMIT,
	fetchDocument,
	isOfflineError,
	listPages,
	type ListQuery,
	listV2Books,
	listV2Highlights,
	newWalk,
	type RateLimiter,
	type ReaderDocument,
} from './readwise.ts';
import { normalizeState, overlapCursor, type ReaderState } from './state.ts';

/** The shape this connector persists; part of its surface for tests. */
export type { ReaderState } from './state.ts';

/**
 * Bumped whenever the document builder produces different output for the same
 * input. Gety only re-writes a document whose `doc_updated_at` moved, so a
 * better extractor cannot reach documents that are already indexed unless the
 * poll deletes and re-adds them.
 *
 * 4: documents without `html_content` now fall back to `content` / `text`.
 * 5: highlights carry their parent's title.
 * 6: documents pin Reader's summary and note on top, highlights carry a byline,
 *    and the text of one document is capped by `max_content_kb`.
 * 7: self-closing noise tags no longer swallow the rest of a page's HTML.
 */
export const EXTRACT_VERSION = 7;

const LOG = 'readwise_reader:';

export default class ReadwiseReaderConnector
	extends Connector<ManifestConfig, ReaderState> {
	/**
	 * Gety calls this before the first poll. Config errors are thrown here so the
	 * connector shows up as misconfigured instead of failing on every poll.
	 */
	override onLoad(): void {
		const options = readOptions(this.config);
		if (
			options.reindex != null && !options.reindex.all &&
			options.reindex.ids.length === 0 && !options.reindex.force
		) {
			console.warn(
				`${LOG} the reindex setting contains no document ids, so it does ` +
					'nothing. Use "all" for a full rebuild, a Reader URL, or ' +
					'"reconcile-force" to apply a withheld deletion check.',
			);
		}
	}

	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const options = readOptions(this.config);
		const previous = normalizeState(this.lastState);
		const limiter = createRateLimiter();
		const startedAt = Date.now();

		const scope = scopeSignature(options);
		const content = contentSignature(options);
		const extract = String(EXTRACT_VERSION);

		// Every id the poll learns about goes into `known`, and a yielded state is
		// only ever produced by `current()`, so a later page cannot mutate a state
		// Gety has already been handed.
		const known = new Set(previous.ids ?? []);
		const titles = new Map<string, string>(
			Object.entries(previous.titles ?? {}),
		);
		const authors = new Map<string, string>(
			Object.entries(previous.authors ?? {}),
		);
		// Child documents are held back until the walk knows their parent title:
		// Reader returns pages newest first, so a highlight or note regularly
		// arrives before the article it belongs to. Emitting them last also
		// keeps every parent ahead of its children in what Gety receives, which
		// matters because deleting a document takes its descendants with it.
		const deferred: ReaderDocument[] = [];
		// Highlights are small and child documents have to wait until their
		// parent is seen to learn its title; a library with thousands of
		// highlights and a parent near the end of the walk needs the room.
		const MAX_PENDING_CHILDREN = 25_000;
		const state: ReaderState = { ...previous, scope, content, extract };
		const current = (): ReaderState => ({ ...state, ids: [...known] });

		// Emits the held-back children with whatever parent titles the walk has
		// learned by now. Nothing is deleted first: a delete cascades to that
		// document's own children, and Gety applies a plain upsert anyway.
		const drainChildren = (): DocUpdate[] => {
			if (deferred.length === 0) {
				return [];
			}
			// A note points at a highlight, which is itself a child: writing in
			// dependency order keeps every parent ahead of its children.
			const held = new Set(deferred.map((doc) => idOf(doc)).filter(Boolean));
			const ordered = [
				...deferred.filter((doc) => !held.has(doc.parent_id ?? '')),
				...deferred.filter((doc) => held.has(doc.parent_id ?? '')),
			];
			const updates: DocUpdate[] = [];
			for (const doc of ordered) {
				const parentId = doc.parent_id ?? null;
				const wire = this.build(
					doc,
					options,
					parentId != null
						? {
							title: titles.get(parentId) ?? null,
							author: authors.get(parentId) ?? null,
						}
						: null,
				);
				if (wire == null) {
					continue;
				}
				updates.push(upsert(wire));
				upserts += 1;
				// A note's parent is a highlight, so the child's own title has to
				// be remembered as well: it is the best label for that note.
				const childId = idOf(doc);
				if (childId != null) {
					titles.set(childId, wire.title);
				}
			}
			deferred.length = 0;
			return updates;
		};

		let upserts = 0;
		let removed = 0;
		let pages = 0;

		try {
			// A setting that changes which documents exist, or how they are read,
			// cannot be reconciled incrementally: the stored copies are stale and
			// the API will not report them as updated.
			const scopeChanged = previous.scope != null && previous.scope !== scope;
			const contentChanged = previous.content != null &&
				previous.content !== content;
			const extractChanged = previous.extract != null &&
				previous.extract !== extract;

			const request = options.reindex;
			const pending = request != null && request.raw !== previous.lastReindex;
			const rebuild = scopeChanged || contentChanged || extractChanged ||
				(pending && request.all);
			if (pending) {
				state.lastReindex = request.raw;
			} else if (request == null) {
				// Clearing the field must let the same value run again later: the
				// stored request is only there to stop a poll loop repeating it.
				state.lastReindex = null;
			}
			this.announce(previous, { scope, content, extract }, {
				scopeChanged,
				contentChanged,
				extractChanged,
				rebuild,
			});

			// Deletes are yielded before any write so an interrupted rebuild leaves
			// a null cursor behind: the next poll starts over instead of trusting a
			// half-refreshed index.
			const forced = pending && request != null && request.force;
			if (rebuild) {
				// Classic-API book highlights are deleted too: they carry RW2 ids
				// that never appear in the Reader v3 walk, so omitting them here
				// would leave them behind forever.
				const stale = [...known, ...(state.v2ids ?? [])];
				known.clear();
				titles.clear();
				authors.clear();
				state.v2ids = [];
				state.cursor = null;
				state.resumeCursor = null;
				removed += stale.length;
				yield { updates: deletesFor(stale), state: current() };
			} else if (!options.includeV2Books && (state.v2ids?.length ?? 0) > 0) {
				// Turning book highlights off only removes the classic-API
				// documents: rebuilding the whole Reader library for it would
				// throw away thousands of untouched v3 documents for nothing.
				const staleV2 = state.v2ids ?? [];
				state.v2ids = [];
				removed += staleV2.length;
				yield { updates: deletesFor(staleV2), state: current() };
			}

			const full = state.cursor == null;
			if (full) {
				console.log(
					`${LOG} full pass over the library (full text ${
						options.fetchFullContent ? 'on' : 'off'
					}, highlights ${options.includeHighlights ? 'on' : 'off'}, feed ${
						options.includeFeed ? 'on' : 'off'
					})`,
				);
			}

			const query: ListQuery = {
				limit: DEFAULT_LIMIT,
				withHtmlContent: options.fetchFullContent,
			};
			if (!full) {
				query.updatedAfter = overlapCursor(state.cursor as string);
			}

			// A pass cut short by the page limit resumes where it stopped, so a
			// library bigger than one walk cannot lose its tail forever.
			const walk = newWalk(full ? state.resumeCursor ?? null : null);
			if (walk.resumeCursor != null) {
				console.log(
					`${LOG} resuming the interrupted pass from its saved page cursor`,
				);
			}

			for await (
				const page of listPages(
					options.token,
					query,
					this.signal,
					limiter,
					walk,
				)
			) {
				pages += 1;
				const updates: DocUpdate[] = [];
				for (const doc of page.results ?? []) {
					const id = idOf(doc);
					if (id == null || !isInScope(doc, options)) {
						continue;
					}
					known.add(id);
					// Parents go out immediately so their titles are known before
					// any child is built; children wait for the end of the walk.
					if (documentKind(doc) !== 'document') {
						deferred.push(doc);
						continue;
					}
					const wire = this.build(doc, options, null);
					if (wire == null) {
						continue;
					}
					updates.push(upsert(wire));
					upserts += 1;
					titles.set(id, wire.title);
					const author = metadataString(wire.metadata, 'author');
					if (author != null) {
						authors.set(id, author);
					}
				}
				if (deferred.length >= MAX_PENDING_CHILDREN) {
					updates.push(...drainChildren());
				}
				if (updates.length > 0) {
					// Updates only: yielding the whole id list per page rewrites
					// megabytes of JSON into SQLite for no benefit, since the
					// watermark does not move until the pass ends.
					yield { updates };
				}
			}

			// Titles are kept for exactly the documents still in the index, so the
			// state cannot grow every time Reader hands back a document that a
			// later reconcile removes.
			for (const id of [...titles.keys()]) {
				if (!known.has(id)) {
					titles.delete(id);
				}
			}
			for (const id of [...authors.keys()]) {
				if (!known.has(id) || !titles.has(id)) {
					authors.delete(id);
				}
			}
			// Every child is written after every parent it can point at, so the
			// reverse link never needs to be repaired by a delete.
			const children = drainChildren();
			state.titles = Object.fromEntries(titles);
			state.authors = Object.fromEntries(authors);
			if (children.length > 0) {
				yield { updates: children, state: current() };
			}

			if (!walk.completed) {
				// The walk stopped early (page limit or a cursor cycle). Committing
				// the watermark here would mark the unseen pages as synced, so the
				// state is saved with the resume cursor instead and the watermark is
				// left untouched.
				state.resumeCursor = full ? walk.resumeCursor : null;
				if (pending) {
					// The requested work did not run: let the same request repeat.
					state.lastReindex = previous.lastReindex;
				}
				console.warn(
					`${LOG} the pass stopped after ${walk.pages} page(s) ` +
						`(${walk.reason}); the watermark stays at ${
							state.cursor ?? 'the start'
						} and the next poll ${
							state.resumeCursor != null
								? 'resumes from the saved page cursor'
								: 'starts this pass over'
						}`,
				);
				yield { updates: [], state: current() };
				return;
			}
			state.resumeCursor = null;

			if (pending && request != null && !request.all) {
				for (const id of request.ids) {
					const updates = await this.reindexOne(
						id,
						options,
						limiter,
						known,
						titles,
						authors,
					);
					if (updates.length === 0) {
						continue;
					}
					state.titles = Object.fromEntries(titles);
					state.authors = Object.fromEntries(authors);
					upserts += 1;
					yield { updates, state: current() };
				}
			}

			if (options.includeV2Books) {
				// The classic API has no incremental query, so this is a full pull.
				// It is off by default precisely because it is two extra requests on
				// every poll; with it on, the pull is the whole book shelf.
				const books = await listV2Books(
					options.token,
					this.signal,
					limiter,
				);
				const pull = await listV2Highlights(
					options.token,
					this.signal,
					limiter,
				);
				// `state.v2ids` is already empty if this poll rebuilt the index
				// (those old ids were deleted with the rest); otherwise it is the
				// classic-API index from the previous poll.
				const before = new Set(state.v2ids ?? []);
				const seen = new Set<string>();
				const updates: DocUpdate[] = [];
				for (const highlight of pull.items) {
					if (highlight.is_discard === true) {
						continue;
					}
					const readerId = ulidIn(highlight.url);
					if (readerId != null && known.has(readerId)) {
						// Already in the index: Reader serves the same highlight.
						continue;
					}
					const bookId = Number(highlight.book_id);
					const wire = buildBookHighlight(
						highlight,
						books.get(bookId) ?? null,
					);
					if (wire == null) {
						continue;
					}
					seen.add(wire.id);
					updates.push(upsert(wire));
				}

				if (!pull.complete) {
					// A partial pull cannot prove a highlight is gone.
					state.v2ids = [...seen];
				} else if (options.reconcileDeletes && before.size > 0) {
					const plan = planReconcile(
						before,
						seen,
						previous.v2Collapses ?? 0,
					);
					state.v2ids = [...seen];
					state.v2Collapses = plan.consecutiveCollapses;
					if (plan.collapsed && !forced) {
						// Keep the counter between polls so three identical truncated
						// pulls eventually confirm real deletions; resetting it here
						// would make book-highlight cleanup impossible forever.
						console.warn(
							`${LOG} book highlights: saw only ${plan.seenCount} of ` +
								`${plan.knownCount}; withholding ${plan.missing.length} ` +
								`deletion(s) this time ` +
								`(attempt ${plan.consecutiveCollapses} of ` +
								`${MAX_CONFIRMED_COLLAPSES}). Set the reindex field to ` +
								'"reconcile-force" to apply them now.',
						);
					} else {
						if (plan.collapsed) {
							console.warn(
								`${LOG} book highlights: applying ${plan.missing.length} ` +
									'deletion(s) with the drift guard overridden',
							);
						}
						updates.push(...deletesFor(plan.missing));
						state.v2Collapses = 0;
					}
				} else {
					state.v2ids = [...seen];
				}

				if (updates.length > 0) {
					yield { updates, state: current() };
				}
			}

			// The watermark is the instant this pass began: a document updated while
			// the pass was in flight can sit behind the pagination cursor, and only a
			// start-based watermark re-reads it next time. `overlapCursor` adds the
			// clock-skew margin when the watermark is read.
			state.cursor = new Date(startedAt).toISOString();
			state.pollsSinceReconcile = (previous.pollsSinceReconcile ?? 0) + 1;

			if (options.reconcileDeletes) {
				// `reconcile-force` is a one-shot request, so it must not be
				// consumed by a poll that is not due to reconcile.
				const due = forced || state.pollsSinceReconcile >=
						options.reconcileIntervalPolls;
				if (due) {
					const seen = await this.enumerate(options, limiter);
					if (seen == null) {
						// The enumeration stopped early (page limit or cursor loop),
						// so its missing ids are not proof of deletion. Back off to
						// the next scheduled check rather than re-walking a large
						// library on every poll.
						state.pollsSinceReconcile = 0;
						console.warn(
							`${LOG} full check did not finish; skipping deletion ` +
								'this time and trying again at the next scheduled check',
						);
					} else {
						const plan = planReconcile(
							known,
							seen,
							previous.collapses ?? 0,
						);
						state.collapses = plan.consecutiveCollapses;
						if (plan.collapsed && !forced) {
							// Back off to the next scheduled check instead of re-walking
							// the library on every poll. Repeated identical answers
							// eventually pass as real deletions: see planReconcile.
							state.pollsSinceReconcile = 0;
							console.warn(
								`${LOG} full check saw only ${plan.seenCount} of ` +
									`${plan.knownCount} documents; withholding ` +
									`${plan.missingCount} deletion(s) this time ` +
									`(attempt ${plan.consecutiveCollapses} of ` +
									`${MAX_CONFIRMED_COLLAPSES}). Set the reindex field to ` +
									'"reconcile-force" to apply them now.',
							);
						} else {
							if (plan.collapsed) {
								console.warn(
									`${LOG} applying ${plan.missingCount} deletion(s) with the ` +
										'drift guard overridden',
								);
							}
							for (const id of plan.missing) {
								known.delete(id);
							}
							removed += plan.missing.length;
							state.pollsSinceReconcile = 0;
							state.collapses = 0;
							if (plan.missing.length > 0) {
								yield {
									updates: deletesFor(plan.missing),
									state: current(),
								};
							}
						}
					}
				}
			}
			console.log(
				`${LOG} ${full ? 'full' : 'delta'} pass done: ${upserts} ` +
					`upsert(s), ${removed} delete(s), ${pages} page(s) in ${
						Date.now() - startedAt
					}ms`,
			);
		} catch (error) {
			if (this.signal.aborted) {
				return;
			}
			if (isOfflineError(error)) {
				// No network: the state is untouched, so the next poll picks up
				// exactly where this one would have.
				console.log(`${LOG} ${messageOf(error)}; skipping this poll`);
				return;
			}
			throw error;
		}

		// Committing the watermark is the last thing that happens: an interrupted
		// or failed pass must look unfinished so the next poll redoes it.
		yield { updates: [], state: current() };
	}

	/**
	 * Re-reads one document named by the `reindex` field.
	 *
	 * Reader can drop a document between the settings being written and the poll
	 * running, and a single request can fail on its own; either way the rest of
	 * the batch and the poll itself must survive it.
	 */
	private async reindexOne(
		id: string,
		options: Options,
		limiter: RateLimiter,
		known: Set<string>,
		titles: Map<string, string>,
		authors: Map<string, string>,
	): Promise<DocUpdate[]> {
		let doc: ReaderDocument | null;
		try {
			doc = await fetchDocument(
				options.token,
				id,
				this.signal,
				limiter,
				{ withHtmlContent: options.fetchFullContent },
			);
		} catch (error) {
			if (this.signal.aborted) {
				throw error;
			}
			console.warn(
				`${LOG} could not re-read document ${id}: ${messageOf(error)}; ` +
					'skipping it',
			);
			return [];
		}
		if (doc == null) {
			console.warn(`${LOG} Reader has no document ${id}; skipping`);
			return [];
		}
		if (!isInScope(doc, options)) {
			console.warn(
				`${LOG} document ${id} is outside the configured scope; skipping`,
			);
			return [];
		}
		const parentId = doc.parent_id ?? null;
		const wire = this.build(
			doc,
			options,
			parentId != null
				? {
					title: titles.get(parentId) ?? null,
					author: authors.get(parentId) ?? null,
				}
				: null,
		);
		if (wire == null) {
			return [];
		}
		// A plain upsert: Gety applies it even when `doc_updated_at` has not
		// moved, and deleting first would cascade to the document's children.
		known.add(id);
		titles.set(id, wire.title);
		const author = metadataString(wire.metadata, 'author');
		if (author != null) {
			authors.set(id, author);
		} else {
			authors.delete(id);
		}
		return [upsert(wire)];
	}

	/**
	 * Builds one Gety document, isolating failures.
	 *
	 * One malformed document (an unparseable date, a pathological HTML body)
	 * should cost that document, not the whole poll.
	 */
	private build(
		doc: ReaderDocument,
		options: Options,
		parent?: ParentInfo | null,
	): WireDoc | null {
		try {
			return buildDoc(doc, options, parent);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(
				`${LOG} skipping document ${idOf(doc) ?? '(no id)'}: ${message}`,
			);
			return null;
		}
	}

	/**
	 * Walks the whole library without fetching content, to learn which ids the
	 * API still has. Only ids in scope are collected: documents excluded by a
	 * setting are not deletions.
	 */
	private async enumerate(
		options: Options,
		limiter: RateLimiter,
	): Promise<Set<string> | null> {
		const seen = new Set<string>();
		const walk = newWalk();
		for await (
			const page of listPages(
				options.token,
				{ limit: DEFAULT_LIMIT },
				this.signal,
				limiter,
				walk,
			)
		) {
			for (const doc of page.results ?? []) {
				const id = idOf(doc);
				if (id != null && isInScope(doc, options)) {
					seen.add(id);
				}
			}
		}
		if (!walk.completed) {
			console.warn(
				`${LOG} enumeration stopped early after ${walk.pages} page(s) ` +
					`(${walk.reason}); the missing ids cannot be trusted for deletion`,
			);
			return null;
		}
		return seen;
	}

	/** Logs why the stored index is being thrown away. */
	private announce(
		previous: ReaderState,
		next: { scope: string; content: string; extract: string },
		changes: {
			scopeChanged: boolean;
			contentChanged: boolean;
			extractChanged: boolean;
			rebuild: boolean;
		},
	): void {
		if (!changes.rebuild) {
			return;
		}
		const reasons: string[] = [];
		if (changes.scopeChanged) {
			reasons.push(`scope ${previous.scope} -> ${next.scope}`);
		}
		if (changes.contentChanged) {
			reasons.push(`content ${previous.content} -> ${next.content}`);
		}
		if (changes.extractChanged) {
			reasons.push(`extractor ${previous.extract} -> ${next.extract}`);
		}
		console.log(
			reasons.length > 0
				? `${LOG} rebuilding the index: ${reasons.join(', ')}`
				: `${LOG} rebuilding the index as requested`,
		);
	}
}

function messageOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.length > 200 ? `${message.slice(0, 200)}...` : message;
}

/** Reads one string field out of a `WireDoc.metadata` value. */
function metadataString(metadata: unknown, key: string): string | null {
	if (
		metadata == null || typeof metadata !== 'object' || Array.isArray(metadata)
	) {
		return null;
	}
	const value = (metadata as Record<string, unknown>)[key];
	return typeof value === 'string' && value !== '' ? value : null;
}

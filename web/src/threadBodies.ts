import type { ThreadMessage } from './api';

/**
 * Which open messages still need their HTML body fetched.
 *
 * Only the newest body travels with the thread; the rest arrive marked
 * `htmlDeferred` and are fetched on demand, which is what keeps a long thread
 * from shipping megabytes nobody reads. Without a body the message falls back
 * to the text/plain part, which is the sender's client's own rendering of its
 * own HTML: [cid:...] markers where the signature images were, and bare
 * <mailto:> and <tel:> after every link.
 *
 * `fetching` holds the ids already asked for, so a re-render does not ask
 * again while the first answer is in flight.
 */
export function messagesNeedingBody(
  messages: ThreadMessage[],
  expanded: ReadonlySet<number>,
  fetching: ReadonlySet<number>,
): number[] {
  return messages
    .filter((m) => expanded.has(m.id) && m.htmlDeferred && !m.bodyHtml && !fetching.has(m.id))
    .map((m) => m.id);
}

/**
 * Puts bodies that have already been fetched back into a freshly loaded
 * thread.
 *
 * The drawer reloads the thread in the background to pick up new replies, and
 * that payload carries the deferred placeholder again. Applied as it comes, it
 * drops a body that is already on screen and the message reverts to plain
 * text under the reader.
 *
 * A body fetched as null is still an answer: the message has no HTML part, so
 * it is not deferred any more either.
 */
export function mergeFetchedBodies(
  messages: ThreadMessage[],
  fetched: ReadonlyMap<number, string | null>,
): ThreadMessage[] {
  return messages.map((m) => {
    if (m.bodyHtml || !fetched.has(m.id)) return m;
    return { ...m, bodyHtml: fetched.get(m.id) ?? null, htmlDeferred: false };
  });
}

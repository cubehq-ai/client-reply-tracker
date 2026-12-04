import { describe, expect, it } from 'vitest';
import { mergeFetchedBodies, messagesNeedingBody } from '../web/src/threadBodies.js';
import type { ThreadMessage } from '../web/src/api.js';

function msg(id: number, over: Partial<ThreadMessage> = {}): ThreadMessage {
  return {
    id, rfcMessageId: `<${id}@test>`, from: 'client@acme.test', to: [], cc: [], bcc: [],
    subject: 'Re: terms', date: '2026-12-01T10:00:00Z', direction: 'in',
    body: 'plain text fallback', snippet: '', isDraft: false, filterReason: null,
    bodyHtml: null, attachments: [], ...over,
  };
}

describe('fetching a deferred message body', () => {
  const none = new Set<number>();

  it('asks for an open message whose body was left behind', () => {
    const messages = [msg(1, { htmlDeferred: true }), msg(2, { bodyHtml: '<p>newest</p>' })];
    expect(messagesNeedingBody(messages, new Set([1, 2]), none)).toEqual([1]);
  });

  it('asks however the message came to be open, not only on a click', () => {
    // "Expand all" opens every message at once; each deferred one still needs
    // its body, which is the case the old expand handler missed.
    const messages = [msg(1, { htmlDeferred: true }), msg(2, { htmlDeferred: true }), msg(3, {})];
    expect(messagesNeedingBody(messages, new Set([1, 2, 3]), none)).toEqual([1, 2]);
  });

  it('leaves a collapsed message alone', () => {
    expect(messagesNeedingBody([msg(1, { htmlDeferred: true })], none, none)).toEqual([]);
  });

  it('does not ask twice while the first answer is in flight', () => {
    const messages = [msg(1, { htmlDeferred: true })];
    expect(messagesNeedingBody(messages, new Set([1]), new Set([1]))).toEqual([]);
  });

  it('does not ask for a message that has no HTML part at all', () => {
    expect(messagesNeedingBody([msg(1)], new Set([1]), none)).toEqual([]);
  });
});

describe('a background refresh of the thread', () => {
  it('keeps a body that has already been fetched', () => {
    // The refresh payload carries the deferred placeholder again; applied raw
    // it drops the body under the reader and the message reverts to the
    // text/plain part, [cid:...] markers and all.
    const refreshed = [msg(1, { htmlDeferred: true }), msg(2, { bodyHtml: '<p>newest</p>' })];
    const merged = mergeFetchedBodies(refreshed, new Map([[1, '<p>signature</p>']]));
    expect(merged[0]!.bodyHtml).toBe('<p>signature</p>');
    expect(merged[0]!.htmlDeferred).toBe(false);
    expect(merged[1]!.bodyHtml).toBe('<p>newest</p>');
  });

  it('remembers that a message had no HTML, rather than asking forever', () => {
    const merged = mergeFetchedBodies([msg(1, { htmlDeferred: true })], new Map([[1, null]]));
    expect(merged[0]!.bodyHtml).toBeNull();
    expect(merged[0]!.htmlDeferred).toBe(false);
    expect(messagesNeedingBody(merged, new Set([1]), new Set())).toEqual([]);
  });

  it('leaves a message nothing has been fetched for untouched', () => {
    const messages = [msg(1, { htmlDeferred: true })];
    expect(mergeFetchedBodies(messages, new Map())).toEqual(messages);
  });

  it('never overwrites a body the server did send', () => {
    const merged = mergeFetchedBodies([msg(1, { bodyHtml: '<p>fresh</p>' })], new Map([[1, '<p>stale</p>']]));
    expect(merged[0]!.bodyHtml).toBe('<p>fresh</p>');
  });
});

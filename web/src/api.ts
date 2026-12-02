export interface User { id: number; email: string; name: string | null; role: 'member' | 'manager' | 'admin'; canSendAsShared: boolean }

export interface QueueItem {
  id: number; conversationId: number; state: string; subject: string;
  clientId: number | null; clientName: string | null; ownerEmail: string | null;
  summary: string | null; reason: string | null;
  confidence: number | null; lowConfidence: boolean;
  lastExternalAt: string | null; slaDueAt: string | null;
  repliedAt: string | null; repliedBy: string | null;
  reopenCount: number; muted: boolean; filterReason: string | null;
  fromEmail: string | null; snippet: string | null;
  mailboxes: string[]; teamName: string | null; lockedBy: string | null;
  source: 'gmail' | 'slack';
  addressedTo: string[];
  slackChannelId: string | null; slackChannelName: string | null;
  fromName: string | null;
  pendingCount: number; oldestPendingAt: string | null;
  lastActivityAt: string | null; preview: string | null;
}

export interface SlackStatus {
  connected: boolean;
  sendEnabled: boolean;
  postingAs: { userId: string; userName: string; teamName: string } | null;
  watchedChannels: number;
  unmappedChannels: number;
}

export interface SlackThread {
  channelId: string; channelName: string; clientName: string | null;
  permalink: string | null; postingAs: string | null;
  pendingCount: number; oldestPendingTs: string | null;
  /** Set once the retention sweep has removed older messages. */
  purgedThroughTs: string | null;
  retentionDays: number;
  /** Everyone named in the window, for rendering `<@U123>` mentions. */
  users: Record<string, { name: string; isInternal: boolean }>;
  messages: {
    ts: string; author: string; authorId: string | null; isInternal: boolean;
    /** Slack's own mrkdwn, rendered in the browser against `users`. */
    text: string; at: string; threadOf: string | null; pending: boolean;
    deleted: boolean; edited: boolean; reactions: Record<string, string[]>;
  }[];
}

export interface InboxFacets {
  needsReply: number;
  noReplyNeeded: number;
  reasons: Record<string, number>;
  unmatched: number;
  lowConfidence: number;
  notReplied: number;
  fresh: number;
  thresholdHours: number;
  total: number;
}

export interface ThreadMessage {
  id: number; rfcMessageId: string; from: string; to: string[]; cc: string[];
  bcc: string[];
  subject: string; date: string; direction: 'in' | 'out'; body: string;
  snippet: string; isDraft: boolean; filterReason: string | null;
  bodyHtml: string | null;
  /** An HTML body exists but was not sent with the thread; fetch on expand. */
  htmlDeferred?: boolean;
  attachments: { id: number; filename: string; mimeType: string; size: number; isInline: boolean; contentId: string | null }[];
}

export interface ThreadView {
  itemId: number; conversationId: number; subject: string; state: string; clientName: string | null;
  messages: ThreadMessage[];
  reply: { to: string[]; cc: string[]; subject: string; inReplyTo: string | null; references: string[]; threadId: string | null; sendAs: string[] };
  lockedBy: string | null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw Object.assign(new Error(data.error ?? `request failed (${res.status})`), { status: res.status, data });
  return data as T;
}

export const api = {
  me: () => request<{ user: User | null; googleSso: boolean }>('/api/auth/me'),
  logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),
  health: () => request<any>('/api/health'),

  counts: (view: string) => request<Record<string, number>>(`/api/counts?view=${view}`),
  queue: (name: string, params: Record<string, string>) =>
    request<{ items: QueueItem[]; total: number }>(`/api/queues/${name}?${new URLSearchParams(params)}`),
  inbox: (params: Record<string, string>) =>
    request<{ items: QueueItem[]; total: number; facets: InboxFacets }>(`/api/inbox?${new URLSearchParams(params)}`),
  teams: (view: string) => request<{ teams: any[] }>(`/api/teams?view=${view}`),

  savedViews: () => request<{ views: any[] }>('/api/saved-views'),
  createSavedView: (name: string, filters: Record<string, string>, shared = false) =>
    request<{ id: number }>('/api/saved-views', { method: 'POST', body: JSON.stringify({ name, filters, shared }) }),
  deleteSavedView: (id: number) => request<any>(`/api/saved-views/${id}`, { method: 'DELETE' }),

  slackStatus: () => request<SlackStatus>('/api/slack/status'),
  slackChannels: () => request<{ channels: any[] }>('/api/slack/channels'),
  updateSlackChannel: (id: string, patch: { clientId?: number | null; watched?: boolean }) =>
    request<{ ok: true; backfilled: boolean }>(`/api/slack/channels/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  slackThread: (itemId: number) => request<SlackThread>(`/api/items/${itemId}/slack-thread`),
  /** Clears one message, or the whole channel when ts is null. */
  slackAnswered: (itemId: number, ts: string) =>
    request<{ ok: true; cleared: number }>(`/api/items/${itemId}/slack-answered`, {
      method: 'POST', body: JSON.stringify({ ts }),
    }),
  slackMarkRead: (itemId: number) =>
    request<{ ok: true; cleared: number }>(`/api/items/${itemId}/slack-answered`, {
      method: 'POST', body: JSON.stringify({ ts: null }),
    }),

  settingsMailboxes: () => request<{ mailboxes: any[]; teams: any[] }>('/api/settings/mailboxes'),
  newPeople: (all = false) => request<{ people: any[]; error?: string }>(`/api/settings/new-people?all=${all}`),
  settingsClients: () => request<{ clients: any[]; unmatched: any[] }>('/api/settings/clients'),
  settingsPost: (path: string, body?: unknown) =>
    request<any>(`/api/settings/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  settingsPatch: (path: string, body?: unknown) =>
    request<any>(`/api/settings/${path}`, { method: 'PATCH', body: JSON.stringify(body ?? {}) }),
  settingsDelete: (path: string) => request<any>(`/api/settings/${path}`, { method: 'DELETE' }),

  rules: () => request<{ rules: any[] }>('/api/settings/rules'),
  createRule: (rule: unknown) => request<any>('/api/settings/rules', { method: 'POST', body: JSON.stringify(rule) }),
  updateRule: (id: number, patch: unknown) =>
    request<any>(`/api/settings/rules/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteRule: (id: number) => request<any>(`/api/settings/rules/${id}`, { method: 'DELETE' }),
  rulePreview: (rule: unknown) => request<any>('/api/settings/rules/preview', { method: 'POST', body: JSON.stringify(rule) }),
  reapplyRules: () => request<any>('/api/settings/rules/reapply', { method: 'POST' }),
  clients: (view: string) => request<{ clients: any[] }>(`/api/clients?view=${view}`),
  users: () => request<{ users: any[] }>('/api/users'),

  bootstrap: (view = 'all') =>
    request<{ clients: any[]; teams: any[]; users: any[]; views: any[] }>(`/api/bootstrap?view=${view}`),
  messageBody: (itemId: number, messageId: number) =>
    request<{ bodyHtml: string | null }>(`/api/items/${itemId}/messages/${messageId}/body`),
  thread: (id: number, refresh = true) => request<ThreadView>(`/api/items/${id}/thread?refresh=${refresh}`),
  events: (id: number) => request<{ events: any[] }>(`/api/items/${id}/events`),

  act: (id: number, action: string, body?: unknown) =>
    request<any>(`/api/items/${id}/${action}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),

  adminOverview: () => request<any>('/api/admin/overview'),
  adminPost: (path: string, body?: unknown) =>
    request<any>(`/api/admin/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }),
  adminDelete: (path: string) => request<any>(`/api/admin/${path}`, { method: 'DELETE' }),
};

export function timeAgo(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function formatDue(iso: string | null): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms < 0) return `overdue by ${timeAgo(iso).replace(' ago', '')}`;
  const hours = Math.round(ms / 3600000);
  return hours < 24 ? `due in ${hours}h` : `due in ${Math.round(hours / 24)}d`;
}

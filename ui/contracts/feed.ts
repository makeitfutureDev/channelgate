// The Activity feed as the server sends it (GET /activity/<id>/api/threads and the stream's
// snapshots, src/web/activity.js browserSnapshot). Type-only: the server's typed helpers import
// these types, so tsc catches drift on both sides. API v2 added the chat-system facts of a row and
// of a pinned conversation; a difference between chat systems reaches a page only as these facts.

/** What a row says about its chat system, as that system's adapter declares it. */
export interface FeedPlatformFacts {
  /** The chat system's id (the conversation id's namespace). */
  platform: string;
  /** The chat system's name, as its adapter declares it. */
  platformLabel: string;
  /** The text of the row's open link. */
  openLabel: string;
  /** The open link's tooltip; it names the browser alternative where there is one. */
  openTitle: string;
  /** The chat system also has a web client the open links can ask for with `?browser=1`. */
  canOpenInBrowser: boolean;
}

/** A turn that runs or waits in a row's thread. */
export interface FeedTurn { origin: string; mine: boolean }

export interface FeedRow extends FeedPlatformFacts {
  channelId: string;
  threadTs: string;
  hidden: boolean;
  dismissed: boolean;
  canComplete: boolean;
  pinned: boolean;
  channelPinned: boolean;
  comment: string;
  title: string;
  channelName: string;
  status: string;
  lastMessageMs: number;
  completedMs: number;
  workingSinceMs?: number;
  turnState?: { active: FeedTurn | null; queued: FeedTurn[]; label: string; detail: string };
  /** The thread can be bound to a voice call. */
  call?: true;
  /** The thread's own open redirect (`/activity/<id>/open/<channel>/<thread>`). */
  url: string;
  /** The conversation's open redirect (`/activity/<id>/open-channel/<channel>`), only where its
   *  chat system gives a link to it. */
  channelHref?: string;
}

export interface FeedPinnedChannel {
  channelId: string;
  channelName: string;
  platformLabel: string;
  channelHref?: string;
}

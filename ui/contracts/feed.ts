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
  /** The newest message a person sent the agent in the thread, as a one-line preview; "" until
   *  one is recorded (a thread from before the column shows none until its next message). */
  lastUserMessage: string;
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

/** A viewer's column layout (src/web/activity-order.js activityColumns). */
export interface FeedColumnLayout {
  order: string[];
  /** Pixel widths by column id; a column without one takes the stylesheet's default track. */
  widths: Record<string, number>;
  hidden: string[];
}

/** Where a column layout applies: computers, or phones and tablets. */
export type FeedColumnDevice = "desktop" | "touch";

/** The feed (GET /api/threads, POST /api/threads/more, the stream's `threads` event, and the
 *  search over every thread, GET /api/threads/search?q=). */
export interface FeedSnapshot {
  rows: FeedRow[];
  /** The true number of rows per filter, beyond the window the snapshot carries — including the
   *  threads past the thread indexes' bound (`beyond`). */
  counts?: Record<string, number>;
  /** Which feed groups ("open", "done", "hidden") have more rows than the window. */
  more?: Record<string, boolean>;
  /** Per feed group, the threads past the thread indexes' bound: counted, not loaded. Above zero,
   *  the list was cut, and the page says so; "Load more" and search still reach them. */
  beyond?: Record<string, number>;
  /** The search this answer is for (GET /api/threads/search only). */
  search?: string;
  pinnedChannels?: FeedPinnedChannel[];
  unavailable?: boolean;
  /** A thread index's read was cut at its bound (some `beyond` count is above zero). */
  truncated?: boolean;
  /** Every conversation the counts hold, listed or past the bound. */
  total?: number;
  updatedAt?: number;
  groupBy?: string;
  groupByVersion?: number;
  groupOrder?: string[];
  groupOrderVersion?: number;
  columns?: FeedColumnLayout;
  columnsVersion?: number;
  /** The touch layout, null until the viewer saves one. */
  columnsTouch?: FeedColumnLayout | null;
  columnsTouchVersion?: number;
}

/** POST /api/group-by. */
export interface FeedGroupByAnswer { groupBy: string; groupByVersion: number }
/** POST /api/group-order. */
export interface FeedGroupOrderAnswer { groupOrder: string[]; groupOrderVersion: number }
/** POST /api/columns. */
export interface FeedColumnsAnswer { device: FeedColumnDevice; columns: FeedColumnLayout; columnsVersion: number }

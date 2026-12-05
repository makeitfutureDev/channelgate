// The gateway control server as one caller sees it: built through the two calls the daemon makes
// for a connection (ctxFromClaims + createGatewayMcpServer) and read over an in-memory MCP
// connection, so a test measures the real `tools/list` answer and calls the real handlers.
//
// seedToolListing() writes one conversation set per chat system: a channel with an admin, a named
// manager and an ordinary member, and the member's own direct message. Call ensureTestEnv() first.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const load = (name: string) => import(name);

export const LISTING_ADMIN = "U_LISTING_ADMIN";
export const LISTING_MANAGER = "U_LISTING_MANAGER";
export const LISTING_MEMBER = "U_LISTING_MEMBER";

export interface ListingPlace {
  platform: string;
  label: string;
  /** Capability claims of a foreground turn in the channel / in the member's own direct message. */
  channel: Record<string, unknown>;
  dm: Record<string, unknown>;
}

// One conversation id and one thread key per chat system, each a real thread by that system's own
// rule (the adapter's `questionFormThread`), so the tools that need a thread register as they do
// in a person's turn.
const SHAPES: Record<string, { channel: string; dm: string; thread: (id: string) => string }> = {
  slack: { channel: "C_LISTING", dm: "D_LISTING", thread: () => "1700000000.000100" },
  msteams: { channel: "19:listing@thread.tacv2", dm: "a:listing-dm", thread: (id) => (id.includes("@thread.") ? "1700000000100" : id) },
  googlechat: { channel: "spaces/LISTING", dm: "spaces/LISTINGDM", thread: (id) => id },
};

export async function seedToolListing(): Promise<ListingPlace[]> {
  const { setUser, upsertChannelEntry, saveChannelMeta } = await load("../../src/config/store.js");
  const { PLATFORM_IDS, platformOr } = await load("../../src/platforms/registry.js");
  const { qualifyConversationId } = await load("../../src/platforms/ids.js");
  const { originForForeground } = await load("../../src/gateway/origins.ts");
  await setUser(LISTING_ADMIN, { approved: true, isAdmin: true, name: "Admin" });
  await setUser(LISTING_MANAGER, { approved: true, isAdmin: false, name: "Manager" });
  await setUser(LISTING_MEMBER, { approved: true, isAdmin: false, name: "Member" });
  const places: ListingPlace[] = [];
  for (const platform of PLATFORM_IDS as string[]) {
    const shape = SHAPES[platform];
    if (!shape) throw new Error(`test/fixtures/gateway-tool-listing.ts has no conversation shape for the chat system "${platform}"`);
    const origin = originForForeground(platform);
    const channelId = qualifyConversationId(platform, shape.channel);
    const dmId = qualifyConversationId(platform, shape.dm);
    const channel = await upsertChannelEntry(channelId, { name: `listing-${platform}`, type: "channel", isDM: false, platform });
    await saveChannelMeta(channel.slug, { channelId, platform, type: "channel", isDM: false, access: "approved", manageAccess: "custom", managers: [LISTING_MANAGER] });
    const dm = await upsertChannelEntry(dmId, { name: `listing-dm-${platform}`, type: "im", isDM: true, platform });
    await saveChannelMeta(dm.slug, { channelId: dmId, platform, type: "im", isDM: true, dmUserId: LISTING_MEMBER });
    const turn = (id: string, slug: string) => ({ channelId: id, slug, threadKey: shape.thread(id), origin, engine: "claude", principalTrusted: true, toolset: "", progressReport: true });
    places.push({ platform, label: platformOr(platform).label, channel: turn(channelId, channel.slug), dm: turn(dmId, dm.slug) });
  }
  return places;
}

type Handlers = Record<string, (body: any) => unknown>;
export interface ListingOptions { handlers?: Handlers; overrides?: Record<string, unknown> }

/** Run `use` against a connected client of the server these claims get. */
export async function withGatewayClient<T>(claims: Record<string, unknown>, use: (client: any, server: any, ctx: any) => Promise<T>, { handlers = {}, overrides = {} }: ListingOptions = {}): Promise<T> {
  const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../../src/mcp/gateway-server.js");
  const ctx = ctxFromClaims(claims, { daemon: createDirectDaemonIpc(handlers) });
  Object.assign(ctx, overrides);
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "tool-listing", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await use(client, server, ctx);
  } finally {
    await client.close();
    await server.close();
  }
}

/** What a caller is offered and what the server registered for it: `tools/list` beside every registration. */
export async function toolListing(claims: Record<string, unknown>, options: ListingOptions = {}): Promise<{ listed: string[]; registered: string[]; audiences: Map<string, string> }> {
  return withGatewayClient(claims, async (client, server) => {
    const listed = ((await client.listTools()).tools as { name: string }[]).map((tool) => tool.name).sort();
    const audiences = new Map<string, string>(server.toolAudiences);
    return { listed, registered: [...audiences.keys()].sort(), audiences };
  }, options);
}

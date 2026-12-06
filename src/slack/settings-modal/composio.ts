// The Slack Settings modal's Composio account lists (You and MCP pages): drawn after the page
// opens and paged or refreshed in place, each guarded by the view's hash and the clicker's
// authority read again. Moved out of src/slack/app.js (bf-app-settings-helpers).
import { buildChannelSettingsErrorView, parseSettingsMetadata, settingsCommand } from "../channel-settings.js";
import { settingsComposioCache } from "../composio-inventory-cache.js";
import { COMPOSIO_INVENTORY_ACTION_ID } from "../composio-inventory-view.js";
import { channelSettingsContext, type Loose, type SettingsState, type SlackClient, type SlackHandlerArgs } from "./access.ts";
import { settingsComposioRequest, settingsRootView } from "./snapshot.ts";

export async function channelComposioSettingsContext(client: SlackClient, state: SettingsState, userId: string) {
  if (!userId || state.ownerId !== userId) throw new Error("This settings view isn't yours. Open your own from a recent reply.");
  if (!["you", "mcp"].includes(state.tab || "")) throw new Error("Open You or MCP to view Composio connections.");
  const args = { channelId: state.channelId, userId, expectedSlug: state.slug };
  await channelSettingsContext(client, { ...args, verifyMembership: true });
  return channelSettingsContext(client, args);
}

interface ComposioDeps {
  context?: typeof channelComposioSettingsContext;
  request?: typeof settingsComposioRequest;
  cache?: typeof settingsComposioCache;
  rootView?: typeof settingsRootView;
}

// The native page opens immediately. Account discovery runs afterward, guarded by the exact
// view hash so a slow response cannot replace a newer page, form, or selection.
export async function hydrateComposioSettings(client: SlackClient, view: Loose | null | undefined, state: SettingsState, {
  context = channelComposioSettingsContext, request = settingsComposioRequest,
  cache = settingsComposioCache, rootView = settingsRootView,
}: ComposioDeps = {}) {
  if (!view?.id || !["you", "mcp"].includes(state.tab || "") || state.form) return;
  try {
    const first = await context(client, state, state.ownerId);
    const input = await request(first.entry, first.meta, state);
    if (cache.peek(input)) return;
    const identity = cache.key(input);
    await cache.load(input);
    const fresh = await context(client, state, state.ownerId);
    if (cache.key(await request(fresh.entry, fresh.meta, state)) !== identity) return;
    const rendered = await rootView(fresh.entry, fresh.meta, state, fresh.userIsAdmin);
    const final = await context(client, state, state.ownerId);
    if (cache.key(await request(final.entry, final.meta, state)) !== identity) return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}), view: rendered });
  } catch (error) {
    if ((error as Loose)?.data?.error === "hash_conflict") return;
    await client.views.update({ view_id: view.id, ...(view.hash ? { hash: view.hash } : {}),
      view: buildChannelSettingsErrorView("Couldn't load connections, or access changed. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

export async function handleComposioSettingsAction({ ack, body, action, client }: SlackHandlerArgs, {
  context = channelComposioSettingsContext, request = settingsComposioRequest,
  cache = settingsComposioCache, rootView = settingsRootView, hydrate = hydrateComposioSettings,
}: ComposioDeps & { hydrate?: typeof hydrateComposioSettings } = {}) {
  await ack();
  try {
    if (body?.view?.callback_id !== "cg_channel_settings_modal" || action?.action_id !== COMPOSIO_INVENTORY_ACTION_ID) throw new Error("Expired settings control.");
    const state = parseSettingsMetadata(body.view.private_metadata);
    const command = settingsCommand(action);
    if (state.form) return; // An inventory click must never replace an open credential form.
    if (state.ownerId !== body?.user?.id || command.c !== state.channelId || command.s !== state.slug || command.u !== state.ownerId
      || !["you", "mcp"].includes(state.tab) || !["composio_refresh", "composio_page"].includes(command.o)) throw new Error("Expired settings control.");
    const current = await context(client, state, body.user.id);
    const input = await request(current.entry, current.meta, state);
    if (command.o === "composio_refresh") cache.invalidate(input);
    const page = command.o === "composio_refresh" ? 0 : command.page;
    if (!Number.isSafeInteger(page) || page < 0 || page > 10_000) throw new Error("Expired settings page.");
    const next = { ...state, composioPage: page };
    const identity = cache.key(input);
    const rendered = await rootView(current.entry, current.meta, next, current.userIsAdmin);
    const fresh = await context(client, next, body.user.id);
    if (cache.key(await request(fresh.entry, fresh.meta, next)) !== identity) return;
    const updated = await client.views.update({ view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: rendered,
    });
    await hydrate(client, updated?.view, next, { context, request, cache, rootView });
  } catch (error) {
    if (body?.view?.id && (error as Loose)?.data?.error !== "hash_conflict") await client.views.update({
      view_id: body.view.id, ...(body.view.hash ? { hash: body.view.hash } : {}),
      view: buildChannelSettingsErrorView("Couldn't refresh connections, or this settings view expired. Reopen Settings and try again."),
    }).catch(() => {});
  }
}

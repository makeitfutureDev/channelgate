// `chat_list`: a native List (the chat system's editable table/tracker) in THIS conversation, one
// tool with an `action` (create, add_item, update_item, items, info), merged in 0.7.3 from Slack's
// slack_list_create, slack_list_add_item, slack_list_update_item, slack_list_items and
// slack_list_info (retired names in ../tool-names.ts).
//
// Offered on any chat system whose adapter declares `lists` AND whose connector has the `lists`
// provider (../../platforms/connector.js LIST_METHODS), never by comparing the chat system's name.
// Today that is Slack, where the provider is the bot-token code of src/slack/lists.js: every call
// is hard-scoped to THIS conversation, the signed run's, never an argument — a List the app
// created here (remembered in the conversation's record) or one shared with it; any other List is
// refused before anything is read or written. `list_id` takes a List id or a pasted List link.
//
// `adapter` and `connector` are for tests (a chat system with the capability that ships none).
import { z } from "zod";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformFor } from "../../platforms/registry.js";
import { effectiveCapabilities } from "../../platforms/contract.js";
import { LIST_METHODS } from "../../platforms/connector.js";
import { actionTool } from "../tool-actions.ts";
import { conversationConnector } from "./conversation-history.js";

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean; [key: string]: unknown };
interface ServerLike {
  registerTool: (name: string, definition: object, handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>) => unknown;
}
interface ListItem { id: string; title?: string; cols: Record<string, unknown> }
interface ListsProvider {
  create(args: { conversationId: string; name: string; description?: string; todoMode?: boolean; columns?: unknown[] }): Promise<{ listId: string; schema?: { name: string; type: string }[] }>;
  addItem(args: { conversationId: string; list: string; name?: string; fields?: Record<string, unknown> }): Promise<{ listId: string; itemId?: string }>;
  updateItem(args: { conversationId: string; list: string; itemId: string; name?: string; fields?: Record<string, unknown> }): Promise<{ listId: string }>;
  items(args: { conversationId: string; list: string; limit: number }): Promise<{ listId: string; items: ListItem[] }>;
  info(args: { conversationId: string; list: string }): Promise<{ listId: string; columns: string[] }>;
}
interface ConnectorLike { ready?: () => boolean; lists?: Partial<ListsProvider> | null }
interface AdapterLike { label: string }
export interface ChatListContext { channelId: string; text: (value: string) => ToolResult }

const hasLists = (connector: ConnectorLike | null | undefined): connector is ConnectorLike & { lists: ListsProvider } =>
  !!connector?.lists && LIST_METHODS.every((method) => typeof (connector.lists as Record<string, unknown>)[method] === "function");

// Shared field schemas: the action kit's flat schema lists one entry per field, and the same
// schema (or its `.optional()`) in several actions is one entry there.
const LIST_ID = z.string();
const NAME = z.string();
const FIELDS = z.record(z.string(), z.any());

export function registerChatList(server: ServerLike, ctx: ChatListContext, { adapter = null, connector = null }: { adapter?: AdapterLike | null; connector?: ConnectorLike | null } = {}): void {
  const { channelId, text } = ctx;
  const platform = platformOfConversation(channelId);
  const surface = (adapter || platformFor(platform)) as AdapterLike | null;
  if (!surface) return;
  if (effectiveCapabilities(surface).lists !== true) return;
  const reach = (): ConnectorLike | null => connector || conversationConnector(platform);
  if (!hasLists(reach())) return;
  const label = surface.label;
  // The provider a call uses, re-read at the call: a transport may have gone away since listing.
  const live = (): ListsProvider | null => {
    const now = reach();
    return hasLists(now) && now.ready?.() !== false ? now.lists : null;
  };
  const notConnected = text(`${label} is not connected right now; try again later.`);

  actionTool(server, ctx, {
    name: "chat_list",
    header:
      `Create and edit a native ${label} List (the ${label} table/tracker people edit over time) in THIS ` +
      "conversation, as the app. `list_id` is the List's id or a pasted List link. Only a List that " +
      "belongs to this conversation is reached: one created here, or one shared with it; any other " +
      "List is refused. For a read-only table or export use a table or a file snippet instead.",
    actions: {
      create: {
        audience: "everyone",
        fields: { name: NAME, description: z.string().optional(), todo_mode: z.boolean().optional(), columns: z.array(z.any()).optional() },
        line:
          "Create a new List. By default a tasklist with a 'Name' text column + a 'Status' select (New / In " +
          `progress / Done). Pass \`todo_mode:true\` for ${label}'s built-in to-do fields instead, or a custom ` +
          "`columns` schema (each: {key, name, type, is_primary_column?, options?}). Returns the new list_id — " +
          "save it to add/update items. The current conversation receives write access automatically so " +
          "members can see the tracker.",
        handler: async (args) => {
          const { name, description, todo_mode, columns } = args as { name: string; description?: string; todo_mode?: boolean; columns?: unknown[] };
          const lists = live();
          if (!lists) return notConnected;
          try {
            const { listId, schema } = await lists.create({ conversationId: channelId, name, description, todoMode: todo_mode, columns });
            const cols = (schema || []).map((c) => `${c.name} (${c.type})`).join(", ");
            return text(`✅ Created List "${name}" — list_id \`${listId}\`.${cols ? `\nColumns: ${cols}` : ""}\nThe current conversation has write access. Add rows now with chat_list actions \`add_item\` / \`update_item\`.`);
          } catch (e) {
            return text(`Couldn't create the List: ${(e as Error).message}`);
          }
        },
      },
      add_item: {
        audience: "everyone",
        fields: { list_id: LIST_ID, name: NAME.optional(), fields: FIELDS.optional() },
        line:
          "Add a row (item). `name` sets the primary/title column. `fields` is an optional map of other " +
          "columns keyed by column name, key, or id → value (e.g. {\"Status\":\"In progress\"}; select values " +
          `accept the option label). Message fields take ${label} message URLs; attachment fields take existing ` +
          `${label} file IDs; link fields take URLs or {original_url, display_name?, display_as_url?} objects. ` +
          "Scalars and arrays are accepted; [] clears these fields. Use `info` first if you're unsure of the columns.",
        handler: async (args) => {
          const { list_id, name, fields } = args as { list_id: string; name?: string; fields?: Record<string, unknown> };
          const lists = live();
          if (!lists) return notConnected;
          try {
            const { listId, itemId } = await lists.addItem({ conversationId: channelId, list: list_id, name, fields });
            return text(`✅ Added item${name ? ` "${name}"` : ""}${itemId ? ` (id \`${itemId}\`)` : ""} to List \`${listId}\`.`);
          } catch (e) {
            return text(`Couldn't add the item: ${(e as Error).message}`);
          }
        },
      },
      update_item: {
        audience: "everyone",
        fields: { list_id: LIST_ID, item_id: z.string(), name: NAME.optional(), fields: FIELDS.optional() },
        line:
          "Update an existing row: `item_id` is the item's id from `items`. Pass `name` to change the title " +
          "and/or `fields` (map of column name/key/id → value, e.g. {\"Status\":\"Done\"}; the same values as " +
          "`add_item`, [] clears) to change other cells.",
        handler: async (args) => {
          const { list_id, item_id, name, fields } = args as { list_id: string; item_id: string; name?: string; fields?: Record<string, unknown> };
          const lists = live();
          if (!lists) return notConnected;
          try {
            const { listId } = await lists.updateItem({ conversationId: channelId, list: list_id, itemId: item_id, name, fields });
            return text(`✅ Updated item \`${item_id}\` in List \`${listId}\`.`);
          } catch (e) {
            return text(`Couldn't update the item: ${(e as Error).message}`);
          }
        },
      },
      items: {
        audience: "everyone",
        fields: { list_id: LIST_ID, limit: z.number().optional() },
        line: "Read the rows: each item's id (needed to update it), its title, and its other column values. `limit` defaults to 100.",
        handler: async (args) => {
          const { list_id, limit } = args as { list_id: string; limit?: number };
          const lists = live();
          if (!lists) return notConnected;
          try {
            const { listId, items } = await lists.items({ conversationId: channelId, list: list_id, limit: limit || 100 });
            if (!items.length) return text(`List \`${listId}\` has no items yet.`);
            const lines = items.map((it) => {
              const extra = Object.entries(it.cols).map(([k, v]) => `${k}: ${v}`).join(" · ");
              return `• \`${it.id}\` — ${it.title || "(untitled)"}${extra ? `  [${extra}]` : ""}`;
            });
            return text(`List \`${listId}\` (${items.length} item${items.length === 1 ? "" : "s"}):\n${lines.join("\n")}`);
          } catch (e) {
            return text(`Couldn't read the List: ${(e as Error).message}`);
          }
        },
      },
      info: {
        audience: "everyone",
        fields: { list_id: LIST_ID },
        line:
          "Show the columns — name, key, id, type, and (for select columns) the available choices. Use this " +
          "to learn the exact fields before adding/updating items on a List you didn't create.",
        handler: async (args) => {
          const { list_id } = args as { list_id: string };
          const lists = live();
          if (!lists) return notConnected;
          try {
            const { listId, columns } = await lists.info({ conversationId: channelId, list: list_id });
            if (!columns.length) return text(`Couldn't read columns for List \`${listId}\` — check the id and that the List is shared with the bot.`);
            return text(`List \`${listId}\` columns:\n${columns.map((c) => `• ${c}`).join("\n")}`);
          } catch (e) {
            return text(`Couldn't read the List: ${(e as Error).message}`);
          }
        },
      },
    },
    replaces: ["slack_list_create", "slack_list_add_item", "slack_list_update_item", "slack_list_items", "slack_list_info"],
  });
}

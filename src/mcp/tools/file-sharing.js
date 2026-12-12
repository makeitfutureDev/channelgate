// Getting ONE file out of a channel's working folder and into something that is not Slack.
//
// Two mechanisms, because the outside world asks for files in two incompatible ways:
//
//   stage_file_for_composio  — for anything reachable through Composio. Composio's file-taking
//     tools want `{name, mimetype, s3key}` pointing at bytes already inside THEIR storage, which
//     a container-side run cannot produce. The daemon stages the file over the Composio REST API
//     with the run's own key and hands back the object. Nothing becomes publicly reachable.
//
//   a public file link — for everything else: an API that ingests by URL rather than by body, or
//     a person who wants a link. This DOES publish the bytes to anyone holding the token, so it
//     is off unless an operator turned it on, and a human-facing `share` link lives 24 hours
//     unless the person named another duration (48 hours at most) and needs a human Approve
//     click. A link is a credential of the conversation: `add_credential`, `list_credentials` and
//     `remove_credential` with type `public_link` (./credentials.ts) run the handlers below
//     (publicLinkHandlers); the older create_/list_/revoke_public_file_link are retired names
//     (../tool-names.ts), refused with the call to use now.
//
// Prefer the first. It is the narrower capability and it covers Drive, Gmail attachments, Slack
// uploads, HubSpot and the rest of the Composio surface in one step.
import { z } from "zod";

import { channelFileRoot } from "../../gateway/channel-file-root.js";
import { openConfinedFile } from "../../gateway/confined-file.js";
import { stageFileForComposio, COMPOSIO_STAGE_MAX_BYTES, COMPOSIO_WORKBENCH_STAGE_MAX_BYTES } from "../../gateway/composio-files.js";
import { composioUrl } from "../../gateway/mcp-catalog.js";
import {
  createPublicFileLink,
  listPublicFileLinks,
  publicFileLinkUrl,
  revokePublicFileLink,
  resolveLinkMinutes,
  SHARE_LINK_DEFAULT_MINUTES,
  SHARE_LINK_MAX_MINUTES,
  UPLOAD_LINK_DEFAULT_MINUTES,
  UPLOAD_LINK_MAX_MINUTES,
  UPLOAD_LINK_MAX_DOWNLOADS,
} from "../../gateway/public-file-links.js";
import { getComposioToken } from "../../config/store.js";
import { getComposioMode, getPublicFileLinksEnabled, getPublicUrl } from "../../config/settings.js";
import { formatBytes } from "../../util/bounded-bytes.js";
import { relayToPerson } from "../../gateway/credential-tools.ts";
import { logEvent } from "../../util/logger.js";
import { platformOfConversation } from "../../platforms/ids.js";
import { platformOr } from "../../platforms/registry.js";
import { audience } from "../tool-audience.ts";

function workspaceFor(slug, meta) {
  return channelFileRoot(slug, meta);
}

function clean(error) {
  return String(error?.message || "failed").replace(/\s+/g, " ").trim();
}

// Human wording for how long a link lives, so a reply can state it without recomputing.
export function describeDuration(minutes) {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = minutes / 60;
  const whole = Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
  return `${whole} hour${whole === "1" ? "" : "s"}`;
}

/**
 * Which Composio API key this run may spend, for the identity the caller named.
 *
 * SDK mode authorizes the current signed identity, then stages with the daemon's SDK project
 * key. It never falls back to saved personal tokens or environment variables.
 *
 * Reuses the ONE definition of the identity precedence — `resolveComposioConnections`, defined in
 * gateway/run-integrations.js and re-exported by run.js, imported lazily so the MCP server does
 * not pull the run orchestrator into every stdio child that never stages a file. The rules it
 * enforces matter here exactly as much as they do when the MCP config is built: a DM has no
 * shared identity, and `composio-agent` is the channel's own key only — there is no organization
 * default.
 */
export async function resolveComposioKey({ identity, authorId, meta, tool, ctx }) {
  if (getComposioMode() === "sdk") {
    const { resolveSdkStaging } = await import("../composio-staging.ts");
    return (ctx?.resolveSdkStaging || resolveSdkStaging)({ identity, tool, ctx });
  }
  const { resolveComposioConnections } = await import("../../gateway/run.js");
  const resolved = resolveComposioConnections({
    userToken: await getComposioToken(authorId),
    channelToken: meta?.composioToken || "",
    isDM: Boolean(meta?.isDM || meta?.type === "im"),
  });
  const side = identity === "user" ? resolved.user : resolved.shared;
  return { key: side.token || "", source: side.source };
}

// The `public_link` type's own arguments per credential tool (checked strictly by ./credentials.ts)
// and its description lines. Every boundary each older tool stated is stated here.
export const PUBLIC_LINK_FIELDS = Object.freeze({
  list: {},
  add: {
    path: z.string().describe("File path relative to this channel's working folder."),
    purpose: z.enum(["upload", "share"]).describe("\"upload\" for a machine fetch, \"share\" for a person."),
    minutes: z.number().int().positive().optional().describe(
      `How long the link stays live. For \"share\": the duration the person named, as given; omit it when ` +
      `they named none (defaults to ${SHARE_LINK_DEFAULT_MINUTES} = 24h, max ${SHARE_LINK_MAX_MINUTES} = 48h). ` +
      `For \"upload\": defaults to ${UPLOAD_LINK_DEFAULT_MINUTES} (max ${UPLOAD_LINK_MAX_MINUTES}).`,
    ),
  },
  remove: { id: z.string().describe("The link id from list_credentials (type public_link).") },
});

export const PUBLIC_LINK_LINES = Object.freeze({
  list: "READ ONLY: this channel's public file links that are still live, with their id, file, purpose, expiry and fetch count; a link's URL is never shown again.",
  add:
    "Mint a TEMPORARY public download URL for one file in this channel's working folder (`path`, `purpose`, optional `minutes`) — anyone holding the " +
    "link can fetch it, with no login. Use it when a person asks for a download link to give to someone outside this " +
    "conversation (a client, a supplier: sending the file into this thread does not reach them), or when an API can only " +
    "ingest by URL. For Composio destinations (Drive, an email attachment) use stage_file_for_composio instead, which publishes nothing. " +
    `purpose \"upload\": for an API that ingests by URL (e.g. GOOGLEDRIVE_UPLOAD_FROM_URL). Lives ` +
    `${UPLOAD_LINK_DEFAULT_MINUTES} minutes by default, ${UPLOAD_LINK_MAX_MINUTES} at most, and may be fetched ` +
    `${UPLOAD_LINK_MAX_DOWNLOADS} times. Hand it to the API and do NOT post it in the conversation. ` +
    `purpose \"share\": for a person who asked for a link. Do NOT ask how long it should stay live first: if ` +
    `they named a duration, pass it as \"minutes\" exactly as given; otherwise omit \"minutes\" and the link ` +
    `lives ${SHARE_LINK_DEFAULT_MINUTES} minutes (24 hours). The ceiling is ${SHARE_LINK_MAX_MINUTES} minutes ` +
    "(48 hours). After minting, tell them how long it lasts and that anyone with the URL can open it, and — " +
    "when they did not name a duration — offer to make one with a different duration. A share link also " +
    "needs a human Approve click. " +
    "Requires an admin to have enabled public file links and set the gateway's Public URL.",
  remove: "Kill one of this channel's public file links immediately, by `id` (from list_credentials). Already-finished downloads cannot be recalled.",
});

export function register(server, ctx) {
  const { slug, channelId, createdBy, text, loadMeta } = ctx;
  // Injectable only so the tests can prove what the tool hands to staging (a proven descriptor,
  // never a path to reopen); production always uses the real function.
  const stageFile = ctx.stageFile || stageFileForComposio;
  const platform = platformOfConversation(channelId);

  server.registerTool(
    "stage_file_for_composio",
    audience("everyone", {
      description:
        "Upload a file from this channel's working folder into Composio's own file storage and return the " +
        "`{name, mimetype, s3key}` object that Composio's file-taking tools require (GOOGLEDRIVE_UPLOAD_FILE, " +
        "GMAIL_SEND_EMAIL attachments, SLACK_UPLOAD_FILE, …). Those tools accept NO path and NO base64 — this is " +
        "how a file you generated here reaches them. Pass the returned object straight through as the tool's file " +
        "argument. Nothing is made publicly reachable and the Composio key never leaves the gateway. " +
        `To send a file into THIS ${platformOr(platform).label} conversation, use \`share_file\` instead — it needs no Composio account. ` +
        `Path is workspace-relative; the limit is ${formatBytes(COMPOSIO_WORKBENCH_STAGE_MAX_BYTES)} on a Composio ` +
        `consumer (MCP) key and ${formatBytes(COMPOSIO_STAGE_MAX_BYTES)} on a project API key.`,
      inputSchema: {
        path: z.string().describe("File path relative to this channel's working folder."),
        tool: z.string().describe("The Composio tool slug the staged file is for, e.g. GOOGLEDRIVE_UPLOAD_FILE."),
        identity: z.enum(["user", "agent"]).describe(
          "Which Composio identity will run that tool: \"user\" = composio-user (the requester's own account), " +
          "\"agent\" = composio-agent. Personal mode uses that identity's key. SDK mode stages in the " +
          "configured project; executing the destination tool still requires the authorized identity and connected account.",
        ),
        filename: z.string().optional().describe("Override the name Composio records; defaults to the file's own."),
        mimetype: z.string().optional().describe("Override the detected MIME type."),
      },
    }),
    async ({ path: relative, tool, identity, filename = "", mimetype = "" }) => {
      let handle;
      try {
        const meta = await loadMeta();
        // A run the gateway did not vouch for has no personal scope: the person it names is not
        // the one whose Composio account `composio-user` would be.
        const { key, source, toolkit } = await resolveComposioKey({ identity, authorId: ctx.unvouchedPrincipal ? "" : createdBy, meta, tool, ctx });
        if (!key) {
          return text(
            `No Composio API key is available for \`composio-${identity}\` in this conversation (${source}). ` +
            (identity === "user"
              ? "Set yours in your private settings, or with change_setting (`personal.composioToken`) in your own direct message with me, then try again."
              : "An admin sets this channel's Composio token in its Settings."),
          );
        }

        // Confine and open BEFORE anything is sent anywhere. openConfinedFile proves the file is
        // still inside this channel's folder at open time, which is what stops a model-supplied
        // path (or a symlink swapped in behind it) reaching the operator home on a channel that
        // mounts one. Only THIS step is a refusal; everything after it is a delivery that either
        // worked or failed, and saying "refused" for an upstream error misleads the model into
        // blaming the user's key.
        let opened;
        try {
          // The requester's own Composio account is the destination: lenient export policy (hidden
          // and credential-shaped files never leave; a report or MEMORY.md may).
          opened = await openConfinedFile(workspaceFor(slug, meta), relative, { protectedNames: "lenient" });
        } catch (error) {
          return text(`Staging refused: ${clean(error)}`);
        }
        // Stage from the descriptor that was just PROVEN to be inside the folder — never reopen the
        // file by path. The container can write this folder, so a path reopened after the proof
        // could by then be a symlink into the operator's home, read by the unsandboxed daemon.
        handle = opened.handle;
        const staged = await stageFile({
          apiKey: key,
          handle,
          toolSlug: tool,
          ...(toolkit ? { toolkitSlug: toolkit } : {}),
          filename: filename || opened.name,
          mimetype,
          mcpUrl: composioUrl(),
        });
        await logEvent("composio_file_staged", {
          channel: channelId,
          author: createdBy,
          slug,
          file: opened.relative,
          bytes: staged.bytes,
          identity,
          tool: staged.tool,
          deduplicated: staged.deduplicated,
          route: staged.route,
        });
        return text(
          `Staged \`${opened.relative}\` (${formatBytes(staged.bytes)})${staged.deduplicated ? " — Composio already held these exact bytes" : ""} ` +
          `for ${staged.tool} on \`composio-${identity}\`.\n\n` +
          `Pass this as that tool's file argument, unchanged:\n\`\`\`json\n${JSON.stringify(staged.file, null, 2)}\n\`\`\`\n` +
          (source.startsWith("sdk-")
            ? "The file is staged in the configured SDK project. Execute with the explicitly authorized identity and connected account; staging grants no account access."
            : `Run the tool on \`composio-${identity}\` — the key that staged it is the only one that can see it.`),
        );
      } catch (error) {
        return text(`Staging failed: ${clean(error)}`);
      } finally {
        await handle?.close().catch(() => {});
      }
    },
  );
}

/**
 * The `public_link` type's handlers (./credentials.ts): mint, list and revoke this channel's
 * public file links. A share link's human Approve click is the gateway's gate (add_credential,
 * type public_link, in ../gateway-server.js), answered inside the turn.
 */
export function publicLinkHandlers(ctx) {
  const { slug, channelId, createdBy, text, loadMeta } = ctx;

  const add = async ({ path: relative, purpose, minutes }) => {
    let handle;
    try {
      if (!getPublicFileLinksEnabled()) {
        return text(
          "Public file links are turned off on this gateway. An admin enables them in Settings → Public file links. " +
          "For a Composio destination, stage_file_for_composio needs no link and is not affected by this switch.",
        );
      }
      const base = getPublicUrl();
      if (!base) return text("Public file links need the gateway's Public URL set in Settings — without it there is no address to hand out.");

      // Validate the duration before touching the filesystem so an over-long request fails with
      // the ceiling named rather than after the work.
      const ttlMinutes = resolveLinkMinutes(purpose, minutes);

      const meta = await loadMeta();
      const opened = await openConfinedFile(workspaceFor(slug, meta), relative);
      handle = opened.handle;
      const size = opened.stat.size;
      await handle.close();
      handle = null;

      const link = createPublicFileLink({
        channelId,
        slug,
        relative: opened.relative,
        filename: opened.name,
        purpose,
        minutes: ttlMinutes,
        createdBy,
      });
      const url = publicFileLinkUrl(base, link.token);
      if (!url) return text("The gateway's Public URL is not a usable http(s) address; a link cannot be built from it.");

      await logEvent("public_file_link_created", {
        channel: channelId,
        author: createdBy,
        slug,
        link: link.id,
        purpose,
        file: opened.relative,
        bytes: size,
        minutes: ttlMinutes,
      });

      const expiry = new Date(link.expiresAt).toISOString();
      const lifetime = describeDuration(ttlMinutes);
      if (purpose === "upload") {
        return text(
          `Public link for \`${opened.relative}\` (${formatBytes(size)}), live ${lifetime} — until ${expiry}.\n` +
          `${url}\n\n` +
          `Hand this to the API that needs it and do not post it in the conversation. It stops working after ` +
          `${UPLOAD_LINK_MAX_DOWNLOADS} fetches or at the expiry above, whichever comes first.`,
        );
      }
      // A share link is for the person: the reply must carry the URL, its lifetime, who can open
      // it and how to revoke it (gateway/credential-tools.ts relayToPerson).
      return text(relayToPerson(
        `Public link \`${link.id}\` for \`${opened.relative}\` (${formatBytes(size)}), live ${lifetime} — until ${expiry}.` +
        (minutes === undefined ? ` The person named no duration: after the text below, offer to make one with a different duration (at most ${describeDuration(SHARE_LINK_MAX_MINUTES)}).` : ""),
        `Public link to \`${opened.relative}\`: ${url}\n` +
        `It lives ${lifetime}, until ${expiry}. Anyone with this URL can download the file until it expires, with no login.\n` +
        `Revoke it any time with \`remove_credential\` (type \`public_link\`, id \`${link.id}\`).`,
      ));
    } catch (error) {
      return text(`Public link refused: ${clean(error)}`);
    } finally {
      await handle?.close().catch(() => {});
    }
  };

  const list = async () => {
    try {
      const links = listPublicFileLinks(channelId);
      if (!links.length) return text("No live public file links in this channel.");
      // Each link is named by its id — the one handle that revokes it — first on its line, so a
      // summary of this list keeps it; the URL is never stored and so never listed.
      const lines = links.map((l) => {
        const cap = l.maxDownloads ? `${l.downloads}/${l.maxDownloads}` : `${l.downloads}`;
        return `• Link id \`${l.id}\` — \`${l.relative}\` (${l.purpose}), expires ${new Date(l.expiresAt).toISOString()}, fetched ${cap}`;
      });
      return text(
        `${links.length} live link(s). In your reply, name each link by its id (the id revokes it: remove_credential, type \`public_link\`); ` +
        `a link's URL is not recoverable and is never listed:\n${lines.join("\n")}`,
      );
    } catch (error) {
      return text(`Couldn't list public file links: ${clean(error)}`);
    }
  };

  const remove = async ({ id }) => {
    try {
      // Scoped to this channel, so a link id learned elsewhere cannot be revoked from here.
      const result = revokePublicFileLink(id, { channelId });
      if (!result.link || result.link.channelId !== channelId) return text("No such link in this channel.");
      await logEvent("public_file_link_revoked", { channel: channelId, author: createdBy, slug, link: id });
      return text(result.ok
        ? `Revoked \`${result.link.relative}\` (${result.link.downloads} fetch(es) had already happened).`
        : `That link was already revoked or expired (${result.link.downloads} fetch(es)).`);
    } catch (error) {
      return text(`Couldn't revoke that link: ${clean(error)}`);
    }
  };

  return { add, list, remove };
}

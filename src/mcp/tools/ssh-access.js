// SSH access to this channel's container, from chat (docs/SSH-ACCESS.md): a person registers
// their ONE public key (bound to the identity that pasted it: `add_credential` with type
// `ssh_key`, whose handlers are sshKeyHandlers below, ./credentials.ts), then asks for their own SSH on
// this channel — immediate for an admin, a channel manager and a direct message's owner, a
// manager's approval card for anyone else (gateway/ssh-self-grant.ts) — and `channel_ssh` with
// action `show` hands out the ssh config block (one tool, its `action` grant, revoke or show:
// ../tool-actions.ts). The daemon-side broker (src/gateway/ssh-broker.js) does the
// actual attach; nothing here can open a session.
import { z } from "zod";
import { getUser, patchChannelMeta, isAdmin, isApproved } from "../../config/store.js";
import { isAuthorized } from "../../gateway/modes.js";
import { logChannelPolicyChange } from "../../config/channel-audit.js";
import { getContainerRuntime } from "../../config/settings.js";
import { logEvent } from "../../util/logger.js";
import { SSH_SELF_GRANT_NEEDS_MANAGER, sshSelfGrantIsAutomatic } from "../../gateway/ssh-self-grant.ts";
import { effectiveWorkDir } from "../../gateway/folders.js";
import {
  addSshKey, connectSnippet, exportHostAuthorizedKeys, grantSshUser, keysForUsers, listSshKeys, listSshSessions,
  removeSshKey, revokeSshUser, sshAccessState, sshBlockedByHomeGrant, sshUsersOf, SSH_PUBLIC_KEY_HELP,
} from "../../gateway/ssh-access.js";
import { resolveSshUser, sshEchoInput, sshPeople, sshPersonLabel } from "../../gateway/ssh-user-ref.ts";
import { actionTool } from "../tool-actions.ts";

// `user` of the grant and revoke actions: one schema, so the flat listing schema holds one entry.
const USER = z.string().optional();

export const KEY_DOC = "Keys are per PERSON (one laptop key registered once), never per channel; the channel is chosen when connecting.";
// Who gets their own access at once and who waits, in the words every SSH answer uses.
export const OWN_ACCESS_RULE = "An admin, a channel manager and the owner of a direct message get their own access at once; anyone else's request is saved and one of this channel's managers (or an admin) approves it on a card";

function when(ms) {
  return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "never";
}

// SSH hands over the channel's whole runtime, so the author must be admitted here by the one
// rule: an admin, or an approved user the channel's policy admits.
function admittedAuthorOf(ctx) {
  const { createdBy, principalTrusted, requireChannelAccess, loadMeta } = ctx;
  return async () => {
    if (!principalTrusted || !createdBy || !(await requireChannelAccess())) return false;
    const meta = await loadMeta();
    return Boolean(meta) && isAuthorized(meta, createdBy, Boolean(meta.isDM), {
      isAdminUser: await isAdmin(createdBy), isApprovedUser: await isApproved(createdBy),
    });
  };
}

function exportKeys() {
  try {
    return exportHostAuthorizedKeys();
  } catch (error) {
    return { written: false, reason: String(error?.message || error) };
  }
}

/** The handlers of type `ssh_key` (./credentials.ts): add, list and remove — the requester's own keys only. */
export function sshKeyHandlers(ctx) {
  const { createdBy, text } = ctx;
  const admittedAuthor = admittedAuthorOf(ctx);

  const add = async ({ public_key, label }) => {
    if (!(await admittedAuthor())) return text("Only a user allowed in this channel can register an SSH key, and only for their own account.");
    let result;
    try {
      result = await addSshKey(createdBy, public_key, { label });
    } catch (error) {
      return text(`❌ ${error?.message || error}`);
    }
    const exported = exportKeys();
    const host = exported.written
      ? "The gateway host now accepts it."
      : `The gateway host is not set up for SSH access yet (${exported.reason}); the key is stored and will be exported once it is.`;
    return text(`${result.created ? "✅ Registered" : "ℹ️ Already registered"} your ${result.parsed.family} key **${result.key.fingerprint}**${result.key.label ? ` (${result.key.label})` : ""}. ${host}\n`
      + `Next: say “enable SSH access for me” in the channel you need (channel_ssh with action \`grant\` and no user), then action \`show\` gives you the ssh config block. ${OWN_ACCESS_RULE}.`);
  };

  const list = async () => {
    if (!createdBy || ctx.unvouchedPrincipal) return text("No user context.");
    const keys = await listSshKeys(createdBy);
    if (!keys.length) return text(`You have no registered SSH key. ${SSH_PUBLIC_KEY_HELP} Then use add_credential (type ssh_key).`);
    return text(keys.map((key) => `• ${key.fingerprint} — ${key.type}${key.label ? ` (${key.label})` : ""}, added ${when(key.createdAt)}, last used ${when(key.lastUsedAt)}, id \`${key.id}\``).join("\n"));
  };

  const remove = async ({ id: key }) => {
    if (!createdBy || ctx.unvouchedPrincipal) return text("No user context.");
    const removed = await removeSshKey(createdBy, key);
    if (!removed) return text("No key of yours matches that fingerprint or id (list_credentials with type ssh_key shows them).");
    exportKeys();
    return text(`✅ Removed your key ${removed.fingerprint}.`);
  };

  return { add, list, remove };
}

export function register(server, ctx) {
  const { channelId, slug, createdBy, text, principalTrusted, requireManage, requireChannelAccess, loadMeta } = ctx;
  // A saved call a manager approved on its card (server.js's control-plane invoker): the only way
  // a non-manager's own grant is applied.
  const approvedBy = ctx.origin === "approval" ? String(ctx.approvedBy || "") : "";
  const admittedAuthor = admittedAuthorOf(ctx);
  const displayName = async (userId) => {
    const user = await getUser(userId);
    return user?.name ? `@${user.name}` : userId;
  };
  // A person as the listing and the revoke answers name them: display name with the id beside it.
  const labelOf = async (userId) => sshPersonLabel((await sshPeople([userId], getUser))[0]);
  const labelsOf = (people) => people.map(sshPersonLabel).join(", ");
  // Who `user` names (gateway/ssh-user-ref.ts): never an unknown value taken as an account id.
  const targetOf = async (user, byName) => resolveSshUser(user, {
    requester: String(createdBy || ""), holders: sshUsersOf(await loadMeta()), lookup: getUser, byName,
  });
  async function patchAuditedMeta(patch) {
    let replaced = null;
    const next = await patchChannelMeta(slug, (meta) => {
      if (!meta) return null;
      const partial = typeof patch === "function" ? patch(meta) : patch;
      if (partial == null) return null;
      replaced = meta;
      return partial;
    });
    if (next) await logChannelPolicyChange({ channelId, slug, actor: createdBy, before: replaced, after: next, source: "mcp" });
    return next;
  }

  const grantAccess = async ({ user }) => {
    const target = await targetOf(user, false);
    if (target.kind === "empty") return text("Name the person as a user id or @mention.");
    if (target.kind !== "person") {
      if (!(await requireManage())) return text("Only this channel's managers (or an admin) can grant SSH access to another person.");
      return text(`“${sshEchoInput(target.input)}” is not the id of an account this gateway knows, so nothing was granted. `
        + "Name the person as a user id or @mention: a grant never guesses a person from a display name (action `show` lists who already has access, with ids).");
    }
    const userId = target.id;
    const self = principalTrusted && userId === createdBy;
    if (self) {
      if (!(await admittedAuthor())) return text("You are not allowed in this channel.");
    } else if (!(await requireManage())) return text("Only this channel's managers (or an admin) can grant SSH access to another person.");
    const record = await getUser(userId);
    if (!self && (!record || !(record.approved || record.isAdmin))) return text(`${userId} is not an approved user of this gateway — an admin approves them first.`);
    const meta = await loadMeta();
    if (!meta) return text("Channel isn't set up yet — send a normal message first.");
    const grant = grantSshUser(meta, userId);
    if (!grant.changed) return text(`${await displayName(userId)} already has SSH access here.`);
    // A person's own grant that needs a manager is applied only as the saved call a manager
    // approved. The control-plane gate posts that card; this is the same rule asked again where
    // the grant is written, against the record being replaced, so the two cannot drift apart.
    const roles = self ? { isAdminUser: await isAdmin(createdBy), isApprovedUser: await isApproved(createdBy) } : null;
    const needsManager = (current) => self && !approvedBy && !sshSelfGrantIsAutomatic(current, userId, roles);
    if (needsManager(meta)) return text(SSH_SELF_GRANT_NEEDS_MANAGER);
    let unapproved = false;
    const saved = await patchAuditedMeta((current) => {
      if (needsManager(current)) { unapproved = true; return null; }
      return { sshUsers: grantSshUser(current, userId).sshUsers };
    });
    if (unapproved) return text(SSH_SELF_GRANT_NEEDS_MANAGER);
    if (!saved) return text("Channel isn't set up yet — send a normal message first.");
    if (self && approvedBy) await logEvent("ssh_self_grant_approved", { channel: channelId, slug, author: createdBy, approvedBy });
    const keys = await keysForUsers([userId]);
    const setup = sshAccessState();
    const notes = [];
    if (!keys.length) notes.push("they have not registered a key yet (add_credential with type ssh_key)");
    if (!setup.configured) notes.push(`the gateway host is not set up for SSH access (${setup.reason})`);
    if (sshBlockedByHomeGrant(meta, getContainerRuntime())) notes.push("connections will be REFUSED while this channel is in Admin mode and the gateway's containerFullAccessHome switch is on");
    return text(`✅ ${await displayName(userId)} may now SSH into this channel's container.${notes.length ? ` Note: ${notes.join("; ")}.` : ""} They run channel_ssh (action \`show\`) here for the connection block.`);
  };

  const revokeAccess = async ({ user }) => {
    const target = await targetOf(user, true);
    if (target.kind === "empty") return text("Name the person as a user id or @mention.");
    const userId = target.kind === "person" ? target.id : "";
    if (!(principalTrusted && userId && userId === createdBy) && !(await requireManage())) return text("Only this channel's managers (or an admin) can revoke SSH access to another person.");
    if (target.kind === "ambiguous") {
      return text(`Several people with SSH access here are called “${sshEchoInput(target.input)}”: ${labelsOf(target.matches)}. Nothing was changed. Name the one you mean as a user id or @mention.`);
    }
    if (target.kind === "unknown") {
      return text(`No person with SSH access here is called “${sshEchoInput(target.input)}”, and it is not the id of an account this gateway knows. Nothing was changed. `
        + `${target.holders.length ? `People with SSH access here: ${labelsOf(target.holders)}.` : "Nobody has SSH access here."} Name the person as a user id or @mention.`);
    }
    const meta = await loadMeta();
    if (!meta) return text("Channel isn't set up yet — send a normal message first.");
    const change = revokeSshUser(meta, userId);
    if (!change.changed) return text(`${await labelOf(userId)} has no SSH access here.`);
    if (!(await patchAuditedMeta(current => ({ sshUsers: revokeSshUser(current, userId).sshUsers })))) return text("Channel isn't set up yet — send a normal message first.");
    const live = listSshSessions({ slug, live: true }).filter((session) => session.userId === userId);
    return text(`✅ SSH access for ${await labelOf(userId)} revoked here. New connections are refused at once.${live.length ? ` ${live.length} open session(s) of theirs will be closed on the next refresh.` : ""}`);
  };

  const showAccess = async () => {
    if (!(await requireChannelAccess())) return text("You are not allowed in this channel.");
    const meta = await loadMeta();
    if (!meta) return text("Channel isn't set up yet — send a normal message first.");
    const setup = sshAccessState();
    const granted = sshUsersOf(meta);
    const requester = principalTrusted && createdBy ? await getUser(createdBy) : null;
    const lines = [`**SSH access for this channel** (\`${slug}\`)`];
    lines.push(setup.configured
      ? `• Gateway endpoint: \`${setup.endpoint.user}@${setup.endpoint.host}${setup.endpoint.port !== 22 ? `:${setup.endpoint.port}` : ""}\``
      : `• Gateway endpoint: **not set up** — an operator runs \`sudo bash scripts/install-ssh-access.sh\` on the gateway host (${setup.reason}).`);
    if (requester) {
      lines.push(`• Your SSH credential/runtime scope: **${requester.isAdmin ? "admin" : "project"}** — HOME logins and configuration match your current-role chat runtime. The project folder is shared with authorized channel workers, and so are Claude and Codex conversation files for the built-in Claude Code and Codex logins; a conversation that runs on an added license keeps its sessions in each runtime's own HOME, so the other role does not see them. Host /sudo history remains private.`);
    }
    if (sshBlockedByHomeGrant(meta, getContainerRuntime())) {
      lines.push("• ⚠️ Connections are REFUSED right now: this channel is in Admin mode while the gateway's `containerFullAccessHome` switch is on (its container would expose the operator's whole home). Turn one of them off.");
    }
    if (!granted.length) lines.push(`• Granted: nobody yet — say “enable SSH access for me”. ${OWN_ACCESS_RULE}.`);
    else {
      const parts = [];
      for (const userId of granted) {
        const keys = await keysForUsers([userId]);
        parts.push(`${await labelOf(userId)}${keys.length ? "" : " (no key registered yet)"}`);
      }
      lines.push(`• Granted: ${parts.join(", ")}`);
    }
    const live = listSshSessions({ slug, live: true });
    if (live.length) {
      const parts = [];
      for (const session of live) parts.push(`${await displayName(session.userId)} since ${when(session.startedAt)}`);
      lines.push(`• Live sessions: ${parts.join(", ")} — the container stays up while any session is open.`);
    } else lines.push("• Live sessions: none.");
    const myKeys = createdBy ? await listSshKeys(createdBy) : [];
    const mine = createdBy && granted.includes(createdBy);
    if (mine && !myKeys.length) lines.push(`• You are granted but have no key registered: ${SSH_PUBLIC_KEY_HELP} Then add_credential with type ssh_key.`);
    else if (!mine && createdBy) lines.push(`• You are not granted here${myKeys.length ? "" : " and have no key registered"}. Say “enable SSH access for me”. ${OWN_ACCESS_RULE}.`);
    if (setup.configured) {
      lines.push("", "Once granted, add this to `~/.ssh/config` on your laptop (your usual key; nothing per channel), then `ssh " + slug + "` or open it with VS Code Remote-SSH:", "```", connectSnippet({ endpoint: setup.endpoint, channel: slug }), "```",
        `To open VS Code straight on the channel folder: \`code --remote ssh-remote+${slug} ${effectiveWorkDir(slug, meta)}\` (from Remote-SSH's own connect menu, File → Open Folder starts in that folder; press OK).`,
        "Inside you are user `agent` in the channel's work folder with your runtime scope's `/home/agent` and CLI logins. Channel conversation files are shared across admin and project runtimes for the built-in Claude Code and Codex logins (an added license keeps its sessions in each runtime's own HOME); a role change requires reconnecting for current permissions. `claude` receives: the channel's tool policy, the gateway tools (no background jobs or approval cards — no thread to post into), your own Composio accounts as `composio-user`, the channel's as `composio-agent`, the channel's MCP servers and its secrets by name — signed in as the gateway's own account, whose usage it counts against. `codex` gets the same gateway tools, Composio accounts, channel MCP servers and secrets, and starts in the channel folder so its AGENTS.md applies; `with-secrets <command>` runs any other command with your channel secrets. Where the gateway's egress proxy is the container's network, those secrets (and the Claude login) are placeholders that only work from inside the box through the proxy, on their declared hosts; your personal ones pause while another person has a session open there; `git@github.com` works through the proxy (Allow network on), and your own `ssh` needs `-o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'`. Everyone in the box shares that one user; set your git identity per session. A daemon restart drops sessions — just reconnect.");
    }
    return text(lines.join("\n"));
  };

  actionTool(server, ctx, {
    name: "channel_ssh",
    header: "SSH access into THIS channel's container. It gives a full shell as the channel (its files, its CLI logins, Claude and Codex), "
      + "the same credential/runtime scope as your own ordinary chat turns (admin or project, based on your current role), with channel-shared Claude/Codex conversation files. "
      + "You must already be allowed in this channel; connecting requires your own registered key (add_credential with type ssh_key). "
      + "One key per person; the channel rides in the ProxyCommand, so one person can connect to several channels at once.",
    actions: {
      show: {
        audience: "everyone",
        fields: {},
        line: "whether the gateway host is set up, who is granted, whether the requester can connect, live sessions, and the ssh config block to paste. "
          + "Use for “how do I SSH into this”, “who has SSH here”, “give me the connection info”",
        handler: showAccess,
      },
      grant: {
        audience: "everyone",
        fields: { user: USER },
        line: "enable YOUR OWN SSH access: omit `user` or pass your own id/mention. "
          + `${OWN_ACCESS_RULE} — the tool then answers that the request is awaiting approval, nothing has changed yet, and the gateway applies it on the click (a manager can also simply grant it to that person). `
          + "Granting another person access requires a channel manager/admin, for whom it is immediate. Pass that person's user id or @mention as `user`",
        handler: grantAccess,
      },
      revoke: {
        audience: "everyone",
        fields: { user: USER },
        line: "remove YOUR OWN SSH access immediately (omit `user` or pass your own id/mention); getting it back follows action `grant`'s rule again. "
          + "Revoking another person's access requires a channel manager/admin, for whom it is immediate: pass their user id, @mention, or the display name action `show` lists (a name shared by several holders is refused with their ids). New connections are refused at once; open sessions are closed on the next refresh",
        handler: revokeAccess,
      },
    },
  });
}

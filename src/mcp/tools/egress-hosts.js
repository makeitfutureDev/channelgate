// This channel's raw network destinations through the egress proxy: one tool, `channel_hosts`,
// whose `action` picks a public SSH host, an admin-approved private destination, or the removal of
// one (src/mcp/tool-actions.ts). The gate (buildControlPlane in ../gateway-server.js) validates and
// canonicalises each request before any card, per action; the older names are retired
// (../tool-names.ts).
import { z } from "zod";
import { addApprovedEgressHost, addApprovedPrivateHost, removePrivateHost } from "../../gateway/egress-hosts.js";
import { LOOPBACK_ALIAS } from "../../gateway/egress/private-hosts.js";
import { actionTool } from "../tool-actions.ts";

// One schema per field, shared by the actions that take it (optional where an action may omit it),
// so the flat listing schema holds one entry per field.
const HOST = z.string().min(1).max(253);
const PORT = z.number().int().min(1).max(65535);

const failed = (ctx, error) => ({ ...ctx.text(`❌ ${error.message}`), isError: true });

export function register(server, ctx) {
  const allowSsh = async ({ host, port }) => {
    try {
      const saved = await addApprovedEgressHost(ctx, host, { port });
      return ctx.text(`✅ ${saved} is allowed in this channel's egress list (TCP ${port === undefined ? "22, 5432, 6543" : port}). Retry SSH using ${port === undefined ? "" : `-p ${port} `}-o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p' and your existing key. Network must remain on; private addresses remain blocked.`);
    } catch (error) {
      return failed(ctx, error);
    }
  };

  const allowPrivate = async ({ host, port, address }) => {
    try {
      const saved = await addApprovedPrivateHost(ctx, host, { port, address });
      const target = `${saved.host.includes(":") ? `[${saved.host}]` : saved.host}:${saved.port}`;
      return ctx.text(`✅ ${target} → ${saved.address} is approved for this channel. Connect to ${target} through the proxy: SSH/SFTP/raw TCP with -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p'; http/https clients use HTTP(S)_PROXY as usual.`);
    } catch (error) {
      return failed(ctx, error);
    }
  };

  const revokePrivate = async ({ host, port }) => {
    try {
      const removed = await removePrivateHost(ctx, host, port);
      return ctx.text(removed.length ? `🗑️ Removed ${removed.join(", ")}.` : `Nothing matched ${host}${port ? `:${port}` : ""}; nothing was changed.`);
    } catch (error) {
      return failed(ctx, error);
    }
  };

  actionTool(server, ctx, {
    name: "channel_hosts",
    header: "The raw network destinations THIS channel may reach through the egress proxy: one exact public SSH host, or one exact private or loopback host:port. "
      + "Each request is checked and made exact before its card is posted; a destination that is already allowed needs no card. "
      + "The durable approval card survives restarts and is never auto-approved. Network must be on. "
      + "None of these grants an SSH key or secret access, enables Network, or enables rawNetwork.",
    actions: {
      allow_ssh: {
        audience: "everyone",
        fields: { host: HOST, port: PORT.optional() },
        line: "request human approval to add one exact PUBLIC SSH hostname or IPv4/IPv6 address (`host`) to THIS channel's egressRawHosts. "
          + "Any authorized channel member with write access may approve; no admin or /sudo is needed. "
          + "Pass `port` for the actual SSH TCP port (1–65535), including 22: the approval opens ONLY that exact host:port. "
          + "Omitting `port` preserves legacy ports 22, 5432 and 6543, while Network must remain on and private addresses remain blocked. "
          + "After approval retry SSH with -o ProxyCommand='/opt/channelgate/bin/cg-egress-connect %h %p' and the existing key",
        handler: allowSsh,
      },
      allow_private: {
        audience: "everyone",
        fields: {
          host: HOST,
          port: PORT,
          address: z.string().max(64).optional().describe("Filled in by the gateway: the pinned address shown on the approval card."),
        },
        line: "request ORGANIZATION-ADMIN approval to let THIS channel reach one exact PRIVATE or LOOPBACK destination `host`:`port` — e.g. a LAN SSH/SFTP server, an FTP server, a NAS, an internal API, or a local MCP server on the gateway host. "
          + "The gateway resolves the host now and PINS that single address; the card shows it and only an admin can approve it. "
          + "Traffic is a raw tunnel (SSH, FTP control, databases, http/https) to the pinned address and stops working if DNS later points elsewhere. "
          + `Services on the gateway host's own loopback (localhost/127.0.0.1) are reached from the container as ${LOOPBACK_ALIAS}:<port>, never 127.0.0.1. `
          + "Cloud metadata, link-local addresses and the gateway's own admin port can never be approved. "
          + "Passive FTP needs each data port approved too; prefer SFTP. For PUBLIC SSH hosts use action `allow_ssh` instead",
        handler: allowPrivate,
      },
      revoke_private: {
        audience: "everyone",
        fields: { host: HOST, port: PORT.optional() },
        line: "remove an approved private destination from THIS channel (`host`, or `host` + `port`). Takes effect on the next connection",
        handler: revokePrivate,
      },
    },
    replaces: ["allow_channel_ssh_host", "allow_channel_private_host", "revoke_channel_private_host"],
  });
}

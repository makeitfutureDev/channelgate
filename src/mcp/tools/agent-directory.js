// Discovery is resolved in the daemon, which owns the live chat connector. The same route
// serves socket-backed container tools and host stdio tools; neither accepts caller identity
// or a destination conversation from model-supplied arguments. A conversation's own directory
// profile is a setting since 0.7.3 (`change_setting` directory.*, ./settings.ts).
import { z } from "zod";
import { audience } from "../tool-audience.ts";

export function register(server, ctx) {
  server.registerTool("search_agents", audience("everyone", {
    description: "Find existing channel agents that can help with a task, or list agents with an empty query. Returns channel links, purposes, examples and active shared skills. Live membership and reply-audience checks filter every result; DMs, group DMs and personal skills are never directory entries. Recommendations do not send or delegate work. Use nextOffset for another page.",
    inputSchema: {
      query: z.string().max(500).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).max(10000).optional(),
    },
  }), async ({ query = "", limit = 20, offset = 0 }) => {
    if (ctx.principalTrusted !== true || ctx.apiPrincipal || !(await ctx.requireChannelAccess())) {
      return ctx.text("Agent discovery requires an authenticated conversation member with current channel access.");
    }
    if (!ctx.daemon.available("agent-directory")) return ctx.text("Agent discovery is unavailable: the live conversation connector cannot be reached.");
    try {
      const result = await ctx.daemon.call("agent-directory", { query, limit, offset, createdBy: ctx.createdBy, channelId: ctx.channelId }, { timeoutMs: 60_000 });
      return ctx.text(JSON.stringify(result));
    } catch {
      return ctx.text("Agent discovery is unavailable. No channel information was returned; try again when the conversation connector is available.");
    }
  });
}

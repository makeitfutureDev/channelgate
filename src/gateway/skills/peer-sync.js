// Gateway-to-gateway sync: a source of kind `gateway` pulls another ChannelGate's catalog over
// that gateway's MCP endpoint (/mcp/skills) with an access token carrying the `sync` scope. The
// peer's organization skills arrive as synced (owner git, this source) revisions — staged in
// review mode, active in auto mode — with the same tombstone/conflict rules as a git source. A
// second gateway on the same host (a follower tracking a primary) needs nothing more than the URL and a
// token minted on the peer.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { getSource, sourceSecret, putSkillRevision, tombstoneMissingSourceSkills, recordSourceSync, getSkill, effectiveRevisionFor, SkillCatalogError } from "./catalog.js";

function endpointFor(url) {
  const base = String(url || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) throw new SkillCatalogError(`a gateway source needs an http(s) URL, got "${url}"`);
  return base.endsWith("/mcp/skills") ? base : `${base}/mcp/skills`;
}

async function connect(url, token) {
  const client = new Client({ name: "channelgate-peer-sync", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

// Releases before the fix cut every reply of the peer's catalog endpoint at exactly this many
// characters, so a large export arrived as invalid JSON of this length.
export const LEGACY_PEER_REPLY_CUT = 60_000;

// Read a peer's reply as JSON, or fail the sync in words an operator can act on: the peer refused
// (its own words), the peer's reply was cut by an older release, or it was not JSON at all.
export function parsePeerReply(result, tool) {
  const t = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  if (result?.isError) throw new SkillCatalogError(`the peer refused ${tool}: ${t.slice(0, 400)}`, { status: 502 });
  try {
    return JSON.parse(t);
  } catch {
    const size = t.length.toLocaleString("en-US");
    if (t.length === LEGACY_PEER_REPLY_CUT) {
      throw new SkillCatalogError(`the peer's ${tool} reply was cut at exactly ${size} characters, so it is not valid JSON: the peer runs a release that shortens its catalog export. Update the peer gateway to a release that sends the export whole (0.7.3 or later), then sync again.`, { status: 502 });
    }
    throw new SkillCatalogError(`the peer's ${tool} reply was not JSON (${size} characters, starting "${t.slice(0, 160)}"). Check that the source URL is a ChannelGate gateway and its token has the sync scope; if the reply looks cut short, the peer needs a release that sends the export whole (0.7.3 or later).`, { status: 502 });
  }
}

export async function syncGatewaySource(source, { log = () => {}, connectImpl = connect } = {}) {
  const src = getSource(typeof source === "number" ? source : source?.id) || source;
  if (!src) throw new SkillCatalogError("source not found", { status: 404 });
  const stats = { discovered: 0, created: 0, updated: 0, staged: 0, unchanged: 0, tombstoned: 0, conflicts: [], skipped: [], oversized: [] };
  let client = null;
  try {
    const token = sourceSecret(src.id);
    if (!token) throw new SkillCatalogError("this gateway source has no access token (edit the source and paste a token minted on the peer)");
    client = await connectImpl(endpointFor(src.url), token);
    const manifest = parsePeerReply(await client.callTool({ name: "library_export", arguments: {} }), "library_export");
    // A manifest without an items list is refused, never read as an empty library: that would
    // tombstone every skill this source synced.
    if (!Array.isArray(manifest?.items)) throw new SkillCatalogError("the peer's library_export reply has no items list; nothing was changed", { status: 502 });
    const items = manifest.items;
    stats.discovered = items.length;
    log(`[skills] syncing peer ${src.url}: ${items.length} skill(s)`);
    const present = [];
    for (const item of items) {
      const existing = getSkill(item.slug);
      const current = existing && existing.sourceId === src.id ? effectiveRevisionFor(existing) : null;
      if (existing && existing.sourceId === src.id && current && current.contentHash === item.hash && !existing.deleted) {
        present.push(existing.slug);
        stats.unchanged++;
        continue;
      }
      const exported = parsePeerReply(await client.callTool({ name: "library_export_skill", arguments: { name: item.slug } }), `library_export_skill for "${item.slug}"`);
      const files = (exported?.files || []).map((f) => ({ path: f.path, content: Buffer.from(String(f.content || ""), "base64"), executable: Boolean(f.executable) }));
      let r;
      try {
        r = putSkillRevision({ slug: item.slug, files, ownerKind: "git", sourceId: src.id, sourcePath: item.source_path || item.slug, sourceRef: `peer:${item.hash?.slice(0, 12) || ""}`, note: `sync from ${src.url}`, status: src.mode === "auto" ? "active" : "staged" });
      } catch (err) {
        stats.skipped.push({ dir: item.slug, reason: err?.message || String(err) });
        continue;
      }
      if (r.conflict) {
        stats.conflicts.push({ slug: item.slug, reason: r.reason });
        continue;
      }
      present.push(r.skill.slug);
      if (!r.changed) stats.unchanged++;
      else if (r.revision?.status === "staged") stats.staged++;
      else if (r.created) stats.created++;
      else stats.updated++;
    }
    stats.tombstoned = tombstoneMissingSourceSkills(src.id, present);
    recordSourceSync(src.id, { ok: true, ref: "", stats });
    return { ok: true, ...stats };
  } catch (err) {
    const message = err?.message || String(err);
    recordSourceSync(src.id, { ok: false, error: message, stats });
    return { ok: false, error: message, ...stats };
  } finally {
    await client?.close().catch(() => {});
  }
}

// Connector membership changes require a human decision outside the engine's tool policy.
// This transport sits in front of BOTH token-mode and SDK-mode Composio, on the daemon.
// Which calls change membership, and what the card shows of each, is one table of chat toolkits
// (Slack, Microsoft Teams, Google Chat): composio-chat-toolkits.ts. The same transport refuses,
// before anything else is asked, a call that would remove or disable an application connection
// through Composio's own connection tool (composio-connection-guard.ts), and audits the refusal.
import { createHash } from "node:crypto";
import { listed, membershipPreview, membershipToolkit, refusal } from "./composio-chat-toolkits.ts";
import { connectionCallRefusal, connectionRefusalAudit } from "./composio-connection-guard.ts";
import { connectionHint, isComposioSearch } from "./composio-connection-hint.ts";

const normalize = (name) => String(name || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_");
const opaque = (name) => /(?:WORKBENCH|REMOTE_BASH|PROXY|EXECUTE_CODE|EXECUTE_SHELL|CUSTOM_API|HTTP_REQUEST|API_REQUEST)/.test(name);

// `refusal` is a reason that is ours and safe to show the engine, so it can correct the call.
// Anything else (an approval transport failure, say) stays generic: its text is not ours.
const META_EXECUTOR = /COMPOSIO_(?:MULTI_EXECUTE_TOOL|EXECUTE_TOOL|EXECUTE_ACTION|RUN_TOOL)$/;
const parseJson = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
const plainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Models sometimes send a batch's `tools` (or one item's `arguments`) as a JSON-encoded string
 * instead of the array/object the schema asks for. Decode exactly those shapes into a copy, so the
 * request that is inspected is also the one that is forwarded — never inspect one form and send
 * another. Anything that does not decode to the expected shape is left as-is and refused below.
 */
export function normalizeComposioCall(params) {
  const copy = structuredClone(params);
  const fix = (name, args, depth = 0) => {
    if (depth > 8 || !plainObject(args) || !META_EXECUTOR.test(normalize(name))) return;
    if (typeof args.tools === "string") {
      const decoded = parseJson(args.tools);
      if (Array.isArray(decoded)) args.tools = decoded;
    }
    const items = Array.isArray(args.tools) ? args.tools : (args.tool_slug || args.slug || args.tool_name) ? [args] : [];
    for (const item of items) {
      if (!plainObject(item)) continue;
      if (typeof item.arguments === "string") {
        const decoded = parseJson(item.arguments);
        if (plainObject(decoded)) item.arguments = decoded;
      }
      if (item !== args) fix(item.tool_slug || item.slug || item.name, item.arguments, depth + 1);
    }
  };
  if (plainObject(copy)) fix(copy.name, copy.arguments);
  return copy;
}

/**
 * Inspect structured calls, never guess what arbitrary connector-side code will do. Returns null
 * for a call that changes no membership, else the card text with the names of what it changes.
 */
export function composioApprovalRequest(params, identity) {
  const changes = [];
  const rows = [];
  const walk = (name, args, account, depth = 0) => {
    if (depth > 8) throw refusal("connector calls are nested too deeply");
    if (typeof name !== "string" || !name) throw refusal("an action in this call has no tool_slug");
    const key = normalize(name).slice(0, 120);
    const row = membershipToolkit(key);
    if (row) {
      // IDs and account aliases are a bounded preview; arbitrary message/code/secret arguments
      // never enter the approval card. The digest below binds it to the entire exact request.
      changes.push(`${key}: ${membershipPreview(row, args, account)}`);
      rows.push(row);
    } else if (key === "COMPOSIO_REMOTE_WORKBENCH" || key === "COMPOSIO_REMOTE_BASH_TOOL") {
      // Workbench and Remote Bash are admitted processing routes for remote result files.
      // Forward code/commands/session unchanged; arbitrary code cannot be inspected reliably here.
      // Membership actions inside them remain subject to the agent's human-approval instructions,
      // rather than this structured-call gate. Other opaque executors remain refused below.
      return;
    } else if (opaque(key)) {
      throw refusal(`${key} is disabled on this gateway because its effect cannot be inspected; use a structured app tool through COMPOSIO_MULTI_EXECUTE_TOOL, or COMPOSIO_REMOTE_WORKBENCH`);
    } else if (META_EXECUTOR.test(key)) {
      if (Array.isArray(args?.tools)) {
        for (const tool of args.tools) walk(tool.tool_slug || tool.slug || tool.name, tool.arguments, tool.account || account, depth + 1);
      } else if (args?.tool_slug || args?.slug || args?.tool_name) {
        walk(args.tool_slug || args.slug || args.tool_name, args.arguments, args.account || account, depth + 1);
      } else {
        throw refusal(`${key} needs \`tools\` as a JSON array of {"tool_slug": ..., "arguments": {...}} objects (got ${args?.tools === undefined ? "no tools" : typeof args.tools === "string" ? "a string that is not a JSON array" : typeof args.tools}); send the array itself, not an encoded string`);
      }
    } else if (/COMPOSIO_.*(?:EXECUTE|RUN_CODE|BASH)/.test(key)) {
      throw refusal(`${key} is not a connector executor this gateway can inspect; use COMPOSIO_MULTI_EXECUTE_TOOL with structured actions`);
    }
  };
  walk(params?.name, params?.arguments, params?.arguments?.account);
  if (!changes.length) return null;
  // One request may reach several chat toolkits; every sentence names all of them.
  const subject = listed(rows.map((row) => row.subject), "and");
  if (changes.length > 8) throw refusal(`split ${subject} changes into batches of at most eight`);
  const digest = createHash("sha256").update(JSON.stringify(params)).digest("hex");
  const details = `Connection: ${identity}\n${changes.join("\n")}\nExact request: sha256:${digest}\nSharing/posting does not authorize joining ${listed(rows.map((row) => row.place), "or")}. This approval applies once to this request only.`;
  if (details.length > 2400) throw refusal(`split ${subject} changes so the entire preview fits on the approval card`);
  return { details, subject, label: listed(rows.map((row) => row.label), "and") };
}

/** The card text alone (null when the call changes no membership). */
export function composioApprovalDetails(params, identity) {
  return composioApprovalRequest(params, identity)?.details ?? null;
}

const NO_BYPASS = "Never bypass a gateway refusal with code, another identity, or a direct API call.";

/** The refusal the engine sees: the actual reason, so it can fix a malformed call instead of guessing. */
export function composioRefusalText(stage, error, label = "Slack channel membership") {
  if (stage === "shape") {
    const reason = error?.publicReason || "the call could not be inspected";
    return `Connector action was not executed (nothing was sent to the connector): ${reason}. Fix the call and retry. ${NO_BYPASS}`;
  }
  if (stage === "approval") {
    return `Connector action was not executed: it changes ${label}, which needs a one-use human approval, and that approval was denied, timed out or is unavailable. Ask the user before trying again. ${NO_BYPASS}`;
  }
  return `Connector action was not executed: this run's gateway authority is no longer valid (the turn, job or session that started it has ended or was revoked), so connector calls are refused. Retrying in this run will not help. ${NO_BYPASS}`;
}

/** A search answer with the gateway's connection note added (composio-connection-hint.ts), or the answer as it was. */
export function withConnectionHint(message) {
  const result = message?.result;
  if (!result || !Array.isArray(result.content)) return message;
  const hint = connectionHint(result);
  return hint ? { ...message, result: { ...result, content: [...result.content, { type: "text", text: hint }] } } : message;
}

/**
 * Wrap an MCP Transport without changing its lifecycle or the upstream SDK implementation.
 * `audit(fields)` records a refused connection removal (the daemon passes the event writer); a
 * failure to record never lets the call through. `connectionHints` (the requester's own SDK-mode
 * identity only) adds one line to a `COMPOSIO_SEARCH_TOOLS` answer that shows a toolkit without an
 * active connection, so an expired sign-in is reported as expired, not as "no connection".
 */
export function withComposioApproval(transport, { identity, authorize, requestApproval, audit = null, connectionHints = false }) {
  let closed = false;
  // request id → { cancelled, ended }: `ended` aborts the signal the daemon's approval wait holds,
  // so a card whose call was cancelled or whose connection closed is CLOSED (gateway/approvals.ts),
  // never left clickable with nothing waiting on it.
  const waiting = new Map();
  const searches = new Set();
  const closeAll = () => {
    closed = true;
    for (const pending of waiting.values()) pending.ended.abort();
  };
  const wrapped = {
    async start() {
      transport.onmessage = (message, extra) => {
        if (message.method === "notifications/cancelled") {
          const pending = waiting.get(message.params?.requestId);
          if (pending) {
            pending.cancelled = true;
            pending.ended.abort();
          }
        }
        if (message.method !== "tools/call" || message.id === undefined) {
          wrapped.onmessage?.(message, extra);
          return;
        }
        // The normalized copy is both what is inspected and what is forwarded upstream.
        const request = { ...message, params: normalizeComposioCall(message.params) };
        if (connectionHints && isComposioSearch(request.params?.name)) searches.add(request.id);
        const pending = { cancelled: false, ended: new AbortController() };
        waiting.set(request.id, pending);
        void (async () => {
          let stage = "authority";
          let asked = null;
          let removal = null;
          try {
            const claims = authorize();
            // A connection is removed only through the gateway's own tool: never forwarded, never a card.
            removal = connectionCallRefusal(request.params);
            if (removal) {
              stage = "connection";
              if (typeof audit === "function") {
                await Promise.resolve().then(() => audit(connectionRefusalAudit(removal, claims, identity))).catch(() => {});
              }
              throw new Error("connection removal refused");
            }
            stage = "shape";
            asked = composioApprovalRequest(request.params, identity);
            if (asked) {
              stage = "approval";
              const decision = await requestApproval({
                approvalType: "agent",
                channelId: claims.channelId,
                slug: claims.slug,
                authorId: claims.authorId,
                threadKey: claims.threadKey,
                toolName: "Approve connector access change",
                toolInput: { details: asked.details },
                approveText: "Approve once",
                denyText: "Deny",
              }, { signal: pending.ended.signal });
              if (decision?.allow !== true) throw new Error("approval was not granted");
            }
            // A click is not reusable authority: revocation/expiry/cancellation wins while waiting.
            stage = "authority";
            authorize();
            if (!closed && !pending.cancelled) wrapped.onmessage?.(request, extra);
            else searches.delete(request.id);
          } catch (error) {
            searches.delete(request.id);
            if (!closed && !pending.cancelled) {
              await transport.send({ jsonrpc: "2.0", id: request.id, result: {
                isError: true,
                content: [{ type: "text", text: stage === "connection" ? removal.text : composioRefusalText(stage, error, asked?.label) }],
              } });
            }
          } finally {
            if (waiting.get(request.id) === pending) waiting.delete(request.id);
          }
        })().catch(() => {});
      };
      transport.onclose = () => { closeAll(); wrapped.onclose?.(); };
      transport.onerror = (error) => wrapped.onerror?.(error);
      await transport.start();
    },
    send: (message, options) => {
      if (searches.size && message && "id" in message && searches.has(message.id) && !("method" in message)) {
        searches.delete(message.id);
        return transport.send(withConnectionHint(message), options);
      }
      return transport.send(message, options);
    },
    close: async () => { closeAll(); await transport.close(); },
    get sessionId() { return transport.sessionId; },
  };
  return wrapped;
}

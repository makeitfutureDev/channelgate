// The HTTP run API's reference (Admin → API, ui/admin-pages/api.ts): the static cards, as kit
// markup. The base URL is the gateway's public URL (or this page's origin) once settings are read.
//
// The run API reuses a thread per conversationKey on one chat system today, and the Make message
// trigger is that system's. The server declares no capability fact for either yet, so a release
// source cannot name the system: the admin shell, which may, passes the facts in (RunThreads).
// Without them the reference says "chat" and leaves the trigger card out.
import { type Child, h } from "../../kit/dom.ts";

export interface RunThreads {
  // The chat system's name ("the <system> channel ID").
  system: string;
  // Make's module that posts a message on it, as a blueprint names it.
  messageModule: string;
  // An example thread link, as a run answer carries it.
  permalinkExample: string;
  // The gateway bot's member id there, "" until it is connected.
  botMemberId: string;
}

const code = (text: string) => h("code", null, text);
const strong = (text: string) => h("strong", null, text);
const verb = (method: "GET" | "POST") => h("span", { class: ["apidoc-verb", method === "GET" ? "get" : "post"] }, method);
const desc = (...children: Child[]) => h("p", { class: "desc" }, ...children);
const pre = (...children: Child[]) => h("pre", { class: "apidoc-pre" }, h("code", null, ...children));
const base = (url: string) => h("span", { class: "apidoc-base" }, url);
// A table in a horizontally scrolling region, so a wide one never widens the page.
function table(label: string, head: readonly string[] | null, rows: readonly (readonly Child[])[]): Child {
  return h("div", { class: "apidoc-table-scroll", attrs: { role: "region", tabindex: 0 }, aria: { label } },
    h("table", { class: "utable apidoc-table" },
      head ? h("thead", null, h("tr", null, head.map(cell => h("th", null, cell)))) : null,
      h("tbody", null, rows.map(cells => h("tr", null, cells.map(cell => h("td", null, cell)))))));
}
const card = (...children: Child[]) => h("div", { class: "setcard" }, ...children);
const NBSP = " ";

export function overview(url: string): Child {
  return card(
    h("h4", null, "Overview"),
    desc("A channel token starts runs in its own conversation, with the permissions of the person who created it."),
    h("div", { class: "apidoc-kv" },
      h("div", null, h("span", { class: "apidoc-k" }, "Base URL"), h("code", { class: "apidoc-base" }, url)),
      h("div", null, h("span", { class: "apidoc-k" }, "Auth header"), code("X-API-Key: <token>"), ` ${NBSP}or${NBSP} `, code("Authorization: Bearer <token>"))));
}

export function endpoints(): Child {
  return card(
    h("h4", null, "Endpoints"),
    table("API endpoints", ["Method", "Path", "Purpose"], [
      [verb("POST"), code("/api/runs"), "Start a run"],
      [verb("GET"), code("/api/runs/:id"), "Status + result of one run"],
      [verb("GET"), code("/api/runs"), ["List recent runs (", code("?status=&limit="), ")"]],
      [verb("POST"), code("/api/runs/:id/stop"), "Abort an in-flight run"],
    ]));
}

export function authentication(tokens: Child): Child {
  return card(
    h("h4", null, "Authentication"),
    desc("Ask the agent in a conversation to create an API token, or open ", strong("Settings → API tokens"),
      " on your Activity dashboard. Copy the token when you create it. Revoking it or losing access to the conversation stops future requests."),
    h("div", { class: "apidoc-table-scroll", attrs: { role: "region", tabindex: 0 }, aria: { label: "Authentication tokens" } },
      h("table", { class: "utable apidoc-table", attrs: { id: "apitok-table" } },
        h("thead", null, h("tr", null, ["Token", "Conversation", "Created by", "Created", "Last used", ""].map(cell => h("th", null, cell)))),
        h("tbody", { attrs: { id: "apitok-rows" } }, tokens))));
}

export function startRun(url: string, threads: RunThreads | null): Child {
  const chat = threads?.system || "chat";
  return card(
    h("h4", null, verb("POST"), " ", code("/api/runs"), " — start a run"),
    desc("Provide a ", code("message"), " (and/or a file). The response returns immediately with a ", code("jobId"), "; the run itself proceeds in the background."),
    table("Run request fields", ["Field", "Type", "Notes"], [
      [code("message"), "string", "The prompt. Required unless a file is supplied."],
      [code("channel"), "string", `Optional. Defaults to the token’s conversation. If supplied, the ${chat} channel ID, slug, or name must identify that conversation.`],
      [code("conversationKey"), "string", `Optional external conversation identifier (1–200 chars, no control characters). Requires a registered ${chat} channel and connected bot. The same channel + key reuses a persistent thread; different events still start separate jobs.`],
      [code("author"), "string", ["Optional attribution label (≤64 chars). Defaults to ", code("api"), "."]],
      [code("file"), "object/string", ["Inline attachment: ", code("{ name, dataBase64 }"), ` (or a raw base64 string). ≤25${NBSP}MB.`]],
      [code("fileUrl"), "string", ["http(s) URL the daemon downloads into the run's ", code("uploads/"), `. ≤25${NBSP}MB.`]],
      [code("fileName"), "string", ["Override the saved filename (with ", code("fileUrl"), "/inline)."]],
      [code("webhook"), "string", ["http(s) URL POSTed once the run finishes (completed ", h("em", null, "or"), " failed)."]],
      [code("harness"), "string", ["Per-run harness ID, such as ", code("claude"), ", ", code("codex"), " (gateway account), ", code("codex-channel"), " (channel account), ", code("codex-eu"),
        ", or ", code("agy"), " (Antigravity, Beta), or a license ID. Must be enabled, configured and approved for this conversation."]],
      [code("engine"), "string", ["Supported alias of ", code("harness"), ". If both are supplied, they must name the same harness."]],
      [[code("model"), " / ", code("effort")], "string", "Per-run model / reasoning-effort override."],
      [code("mode"), "string", ["Capability profile: ", code("read"), ", ", code("worker"), ", ", code("auto"), ", ", code("full"), ", ", code("clean"), " (aliases ", code("bash"), "→worker, ", code("admin"), "→full)."]],
      [code("idempotencyKey"), "string", `Any unique-per-request string. A repeat POST with the same key within 15${NBSP}min returns the original job instead of starting a second run. A key is matched only against runs started by a token of the same conversation (the organization-wide key has one key space of its own).`],
    ]),
    desc(code("codex-channel"), " selects ", strong("Codex (channel account)"), " and requires Enterprise plus a Codex account connected to the target conversation. It keeps a separate session from the gateway's ",
      code("codex"), " and ", code("codex-eu"), " harnesses. An explicit ", code("harness"), " or ", code("engine"),
      " pins this run; a provider failure does not silently switch it to another harness. Omit both to use the thread/channel/gateway selection."),
    desc(code("agy"), " has no license of its own: it resolves to this conversation's usable Antigravity license (with the others as its pool, unless ", code("licenses"),
      " names them), and the responses carry that license's ID. Without one the request is refused with ", code("400"), " and the remedy: an organization admin adds an Antigravity license on the Licenses page. Antigravity is never a failover target."),
    desc(strong("Responses:"), " ", code("202"), " a fresh run started · ", code("200"), " an idempotent hit (", code("reused:true"), ") · ", code("400"), " validation error · ",
      code("409"), " an event key belongs to another keyed conversation · ", code("429"), " too many runs in flight (max 25) · ", code("503"),
      ` ${chat} unavailable or thread verification failed for a keyed conversation. `, code("401"), " if the token is missing or wrong."),
    desc("POST, status, list and webhook responses include ", code("harness"), " and the compatible ", code("engine"),
      " alias with the same ID. At completion they identify the harness actually used. For a reused conversation the live thread selection resolves after waiting for its queue; the initial response reports the admission selection."),
    desc("POST, status, list and webhook responses include ", code("threadTs"), ", ", code("threadReused"), " and ", code("threadPermalink"),
      ". Headless runs return null timestamps/links; link lookup failure also returns null. ", code("threadReused"), " means an existing thread was used for this event; ",
      code("reused"), " means the event itself was deduplicated. Keyed runs resolve the agent session after acquiring the thread queue: ", code("sessionId"), " and ",
      code("resumeCommand"), " are null until completion. A deleted root is replaced; access errors or throttling fail without creating a duplicate thread."),
    pre("curl -X POST ", base(url), `/api/runs \\
  -H "X-API-Key: <your token>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "message": "Summarize the last 24h of #ops and list open action items",
    "channel": "C0123456789",
    "conversationKey": "mail:thread:conversation-42",
    "idempotencyKey": "make-exec-42",
    "webhook": "https://hook.eu2.make.com/xxxxxxxx"
  }'`),
    pre(`202 Accepted
{
  "ok": true,
  "jobId": "a1b2c3d4e5f6",
  "status": "running",
  "harness": "claude",
  "engine": "claude",
  "conversationKey": "mail:thread:conversation-42",
  "threadTs": "1791540000.000001",
  "threadReused": false,
  "threadPermalink": ${JSON.stringify(threads?.permalinkExample || "https://…")},
  "sessionId": null,
  "resumeCommand": null,
  "statusUrl": "/api/runs/a1b2c3d4e5f6"
}`));
}

export function status(): Child {
  return card(
    h("h4", null, verb("GET"), " ", code("/api/runs/:id"), " — status + result"),
    desc("Poll the ", code("statusUrl"), " from the start response. ", code("status"), " is one of ", code("queued"), ", ", code("running"), ", ", code("completed"), ", ",
      code("failed"), ", ", code("stopped"), ", ", code("interrupted"), ". The answer text is in ", code("result"), " once completed."),
    pre(`{
  "ok": true,
  "jobId": "a1b2c3d4e5f6",
  "status": "completed",
  "harness": "claude",
  "engine": "claude",
  "sessionId": "…",
  "resumeCommand": "…",
  "createdAt": "2026-07-06T12:00:00.000Z",
  "completedAt": "2026-07-06T12:00:08.000Z",
  "costUSD": 0.0123,
  "costEstimated": false,         // true = priced from the usage ledger (Codex reports no cost)
  "durationMs": 8421,
  "result": "…the answer text…",
  "error": null
}`));
}

export function list(): Child {
  return card(
    h("h4", null, verb("GET"), " ", code("/api/runs"), " — list recent runs"),
    desc("Newest first. Optional ", code("?status="), " filter and ", code("?limit="), " (default 50, max 200), applied after a channel token's list is narrowed to its own conversation. Returns ",
      code("{ ok, jobs: [ … ] }"), " with the same shape as a single run."));
}

export function stop(): Child {
  return card(
    h("h4", null, verb("POST"), " ", code("/api/runs/:id/stop"), " — stop a run"),
    desc("Aborts an in-flight run. ", code("202"), " with ", code("status:\"stopping\""), "; ", code("409"), " if it's already finished, ", code("404"), " if unknown. Whatever it cost so far is still billed."));
}

export function webhook(): Child {
  return card(
    h("h4", null, "Completion webhook"),
    desc("If you pass a ", code("webhook"), `, the daemon POSTs this JSON once the run settles (10${NBSP}s timeout). Better than polling — let the automation resume on delivery.`),
    pre(`{
  "jobId": "a1b2c3d4e5f6",
  "status": "completed",          // or "failed"
  "sessionId": "…",
  "resumeCommand": "…",
  "harness": "claude",
  "engine": "claude",
  "costUSD": 0.0123,
  "costEstimated": false,         // true = priced from the usage ledger (Codex reports no cost)
  "durationMs": 8421,
  "error": null,
  "result": { "content": "…the answer text…" }
}`));
}

export function makeQuickStart(url: string, threads: RunThreads | null): Child {
  const chat = threads?.system || "chat";
  return card(
    h("h4", null, "Make.com quick start"),
    desc("Use an ", strong("HTTP → Make a request"), " module:"),
    table("Make HTTP settings", null, [
      [strong("URL"), [h("code", { class: "apidoc-base" }, url), code("/api/runs")]],
      [strong("Method"), code("POST")],
      [strong("Header"), code("X-API-Key: <your token>")],
      [strong("Body"), ["JSON — ", code("message"), " (required), optional ", code("channel"), ", ", code("webhook"), ", and ", code("idempotencyKey"), " set to the Make execution id."]],
    ]),
    desc("Point the ", code("webhook"), " at a Make custom-webhook trigger so the scenario continues when the run finishes. Set ", code("conversationKey"),
      ` to the external conversation ID to keep its events in one ${chat} thread, and `, code("idempotencyKey"), " to a unique event ID to deduplicate retries within 15 minutes."));
}

// Only when the shell names the chat system the trigger posts on.
export function makeMessageTrigger(threads: RunThreads | null): Child {
  if (!threads) return null;
  const { system, messageModule, botMemberId } = threads;
  return card(
    h("h4", null, `Make.com → ${system} message trigger`),
    desc(`Use this alternative when the automation must post a visible ${system} message that triggers the gateway bot. The Make connection below posts as the Integromat bot; its app/bot identity must be trusted, and its ${system} bot user must be approved like any other author.`),
    table(`Make ${system} trigger settings`, null, [
      [strong("Bot member ID"), [code(botMemberId || "your bot's member ID"), ` (shown here once ${system} is connected) — save `, code(`<@${botMemberId || "BOT_MEMBER_ID"}>`),
        " at the start of ", code("mapper.text"), "."]],
      [strong("Make bot user"), `the member your Make ${system} connection posts as (shown on its messages) — must be approved under Users.`],
      [strong("Trusted identity"), ["Allow the Integromat app ", code("A0X0JM3SB"), " or bot ", code("B059F7J9QR4"), " under Settings → Trusted bot apps."]],
      [strong("Channel access"), "Both the gateway bot and the Make app must be members of the destination channel."],
      [strong("Message format"), [code("mrkdwn: true"), ", ", code("parse: false"), "; ", code("link_names"), " is not required for an explicit member-ID mention."]],
      [strong("Thread target"), ["Map the root timestamp: ", code("{{ifempty(62.thread_ts; 62.ts)}}"), ". Replace ", code("62"), " with the source module number in your scenario."]],
    ]),
    desc(strong("Important:"), " verify the mention is present in the saved/exported ", code("mapper.text"), ", not only visible in Make's editor. A trusted bot without the saved mention is intentionally ignored."),
    desc("Blueprint core (the connection ID and mapped module numbers are scenario-specific):"),
    pre(`{
  "subflows": [
    {
      "flow": [
        {
          "id": 142,
          "module": ${JSON.stringify(messageModule)},
          "version": 4,
          "parameters": {
            "__IMTCONN__": 0
          },
          "mapper": {
            "text": "<@BOT_MEMBER_ID> Summarize this update and reply in this thread: {{62.text}}",
            "parse": false,
            "mrkdwn": true,
            "channel": "{{62.channel}}",
            "thread_ts": "{{ifempty(62.thread_ts; 62.ts)}}",
            "channelWType": "manualy",
            "reply_broadcast": false
          }
        }
      ]
    }
  ],
  "metadata": {
    "version": 1
  }
}`));
}

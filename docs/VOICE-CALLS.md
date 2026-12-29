# Voice calls with a channel's agent (Beta)

Talk to your agents from a voice-call overlay on your personal Activity dashboard instead of
typing. A call is in one conversation at a time, on Slack, Microsoft Teams or Google Chat: what
you ask for runs there, as you, and everything said is logged there. You can ask what you are working on, move the call to another
conversation or channel, and keep talking.

## What a call does

1. Open a call from any of these places, on Slack, Microsoft Teams or Google Chat: the
   **📞 Call** button under an agent reply or the typed `/call` (a private link, yours alone,
   valid ten minutes, opens the dashboard with the overlay bound to that thread), the **Call
   the agent** icon on an Activity row, or the dashboard's own **📞 Call** button, which starts
   a call in no conversation yet. The reply button is only shown while the gateway has voice
   calls configured. Whoever presses it, or types `/call`, gets a link for their own account when
   they may talk in that conversation, and a private refusal otherwise. On Google Chat the button
   needs the HTTP endpoint connection; over Pub/Sub the reply lists `/call` instead.
2. Press **Start call**, allow the microphone and talk. The voice knows your eight most recent
   open conversations (the same list as your Activity page) and, when the call is in a thread,
   its recent messages (up to 40, read before it says a word). You can interrupt it.
   The voice is the **phone line**, not the agent: it knows only what is in those messages and
   what the agent answers. Ask "what did the agent write about the deploy?" and it quotes the
   thread; ask anything that is not in a message and it tells you it is asking the agent, posts
   the question in the thread under your own name and picture ("🎙️ …") and relays the reply when
   it arrives.
   It never fills in an answer of its own.
   The call opens in a side panel on the right; the dashboard stays usable beside it. While you
   are in a call the header's **📞 Call** button turns green and shows the call time — click it
   (or the panel's ×, or press Escape) to hide or show the panel and its transcript; hiding never
   ends the call. While in a call, clicking another row's **Call the agent** icon moves the
   existing call to that thread. Nothing about the call is posted into the threads it works with
   except your spoken requests (see "Where a call is written down" below).
3. Ask "what am I working on?", "what is waiting in #sales?", or "find the pipeline review": the
   voice lists or searches your own conversations, with a channel filter when you name one. Say
   "search everything in #sales for the pricing": it searches every thread the agent took part in
   there, including other people's, since you can see that channel. Say "open that one" or
   "switch to #sales": the call moves there and the voice tells you where it left off. Leaving a
   channel posts what was said there into the call's hub in that channel. Naming a channel
   without a conversation puts the call at that channel's top level: nothing is posted until you
   ask for something.
4. Ask for work: "build the export, run the tests, tell me when it is done". The voice hands the
   request to that channel's agent, which runs it as a normal turn in the current thread — in the
   channel's container, with its files, tools, memory and credentials, under the channel's mode
   and queue. On Slack the thread shows your request under your own name and picture, starting
   with 🎙️ and ending with "↪ from voice call", a link to the call's hub in that channel (Slack
   adds its small "APP" tag); on Teams and Google Chat, where an app cannot post under a person's
   name, it is the agent's line "🎙️ **<you> (voice call):** …" with the same link. Then come the thread's usual
   progress and the agent's answer with the usual reply menu. At a channel's top level the request itself
   becomes a **new channel message**, exactly like a typed @mention: everyone sees it in the
   channel, the agent answers in its thread, and the call follows that thread for your next
   requests (say "switch to #channel" again for a fresh top-level message). The voice tells you
   when it is done. If you have moved the call elsewhere since, it only says in one sentence that
   an answer is waiting in that other conversation and offers to switch back; the content is read
   once you switch or ask for it. Ask "is it done?" or "what
   was said here?" at any time. Ask "read me the last messages of the Otter thread" for any of
   your conversations: the voice reads it where it is, without moving the call, and says which
   conversation the messages come from.
   With the Gemini voice, anything you ask to be done, written, sent, changed, checked or looked
   up (your mail, a calendar, a deploy, any app), or anything you want the agent to answer, goes
   to the agent as a task; the voice's own reading is only for telling you what a thread or your
   list already says when you ask to hear it. When it cannot tell which you want, it asks "Shall I
   send that to the agent?". It says a request was sent only after the gateway started it: if the
   voice says "I sent it" and no task was started, the gateway tells it so and it corrects itself.
   Say "open my direct messages" (in any language) and the call moves there at once.
   Only a request is sent: a remark such as "This is the first thread" or "OK" is answered by the
   voice and never posted (the gateway holds it back even if the voice tries). A request that
   stops mid-phrase ("…reply with the word") is held too, and the voice asks you to finish it;
   once a request is sent, the voice repeats what it sent so you can correct a misheard word.
5. Say **“mark this thread done”** or **“close this conversation”** to complete it directly.
   You must be the thread's starter with current access. For another conversation, open it first;
   the voice resolves ambiguous references and names the conversation in its acknowledgement.
   Completion updates Activity (and, on Slack, the ✅ on the thread's first message) without
   dispatching a task, cancelling work or ending the call. If Slack cannot add the checkmark
   immediately, Done stays saved and the marker retries. “The agent finished” alone does not request completion. Participants can
   use personal Hide in Activity instead. A new spoken task in the thread reopens it. New threads started by a spoken task belong to the caller.
6. Ask **“which model is this thread on?”** or say **“switch this thread to Codex”**, **“use
   Opus here”**, **“set the effort to high”**. With the Gemini voice this is answered and done by
   the gateway itself, without a task for the agent. It covers what the one thread the call is in
   runs on, and nothing else: the harness (Claude Code or Codex), the license when the harness
   has several, the model and the effort; “the default” gives the thread back to the
   conversation's own choice. Say **“for the whole conversation”** (“make Codex this
   conversation's default”, “what is this conversation's default model?”) and the same four are
   read or changed as the conversation's default, which every thread without a choice of its own
   follows; anyone the conversation admits may change it, as with the typed `/model channel`.
   At a channel's top level, where no thread is open, the conversation's default is what the
   voice reads and changes, whether you ask for "this thread" or for the conversation: everything
   the voice says about settings there starts with the same sentence, “There is no thread here,
   so a change would apply to the default of #ops.”, and your yes changes that default. The
   read-back of a conversation's default always names the conversation. Asked for from inside a thread, a conversation's default also makes
   that thread follow it: the thread's own choice is cleared, also when the default already was
   what you named, and the read-back says so before you answer. The voice first reads back what
   would change and waits. The change
   is made only after **you** said yes: the gateway checks its own transcript of your microphone
   for a yes spoken after the read-back, so neither the voice deciding on its own, nor a “yes”
   it reads out of a message, nor one you said earlier changes anything. Answer with a plain
   yes: “yes”, “okay”, “go ahead”, “da”, “ja”, “oui”, “sí” and the like are recognised (English,
   Romanian, German, French, Spanish, Italian, Portuguese and Dutch), also with a please or with
   the order repeated (“yes, change it”). Say anything else, a yes with a condition (“yes, but
   use medium”) or a yes in another language, and nothing happens: the voice asks again and
   tells you which words it needs. If somebody changed the thread's harness, model or effort
   while the voice was asking, nothing is changed either and the voice says so. A yes to a
   change for the thread never confirms one for the conversation, or the other way round. A
   change is stored at once, also while the thread is working: a request that is running
   finishes on what it started with, and requests already queued there and every later message
   use the new setting. A harness chosen for a thread is that thread's own choice (it is no
   longer answered by the other harness on failure), and the thread gets one line, “Settings
   changed for this session: …” or “Settings changed for this conversation: …”, because the
   people there did not hear the call. A conversation default changed from a call that is in a
   thread also resets that thread's own choice, so the thread follows the new default; the voice
   says so. By voice you cannot change a conversation's mode, Auto or the network switch.
7. Say goodbye or press **Hang up**. The call's record in your direct message receives the
   summary — duration, the tasks you dispatched with links to their threads, the estimated voice
   cost, each channel's hub — and the full transcript; each hub gets a closing line. One line
   about the call (date, duration, conversations, tasks) is saved to your DM memory, so your
   personal agent remembers what you were working on.

### Where a call is written down

- **The record**: when the call starts, a thread opens in your direct message with the agent. It
  links each channel's hub as it opens and, at the end, holds the whole call.
- **One hub per channel**: the first time you talk in a channel or send work to one of its
  threads, a hub thread opens there ("📞 Voice call — <you>"). It lists every request with a link
  to its thread, how each ended, and what was said while the call was in that channel. Come back
  to the channel during the same call and the same hub continues. For your own direct message,
  the record is the hub.
- **The threads you work with** get only your requests, each linking back to the hub. Requests to
  different threads run in parallel; the voice tells you as each one finishes.

Chatting with the agent works the same way: in your direct message (all your conversations) or in
a channel thread (that channel's), "tell that thread to …" is sent at once — your message is the
approval — and collected in the channel's hub (a channel thread you chat in is its own hub).

## Make it talk the way you want

Activity → Settings → **Voice calls** is yours alone and applies to your next call. The same
preferences are settings of the settings layer (`personal.voice.*`, `src/gateway/settings/personal.ts`):
you can also read and change them by typing `/my` (for example `/my voice-style concise`) in any
chat system, answered privately, or by asking the agent in a message. A call never changes them,
nor any other setting of yours (reminders, summaries, reply mentions, voice clips, your Composio
account): asked to, the voice says to use the Activity page or `/my`, and a spoken task that asks
the agent to is refused in the same words.

- **Language** — the default it speaks; leave it empty and it follows whatever language you use.
  Switching language mid-call works either way.
- **Style** — *Brief* (short answers, gets on with it), *Conversational* (a little more, elaborates
  when asked) or *Thinking partner* (listens while you think aloud, reflects back, asks one
  question at a time, proposes only when asked).
- **Patience** — how long it waits after you stop talking: *Quick*, *Normal* or *Patient*, which
  waits through pauses and asks whether you are done rather than answering a half-sentence.
- **Your instructions** — free text up to 2,000 characters, read at the start of every call after
  the gateway's own rules: how to address you, what to confirm before doing, what to keep short.
- **Voice engine** — Gemini, ChatGPT or the gateway default; only the engines an administrator
  turned on are offered (see "ChatGPT voice" below).
- **Task speed** — *Normal*, or *Quick*: tasks you ask for on a call run with low reasoning effort
  on the thread's own model, so short questions come back sooner. Typed messages are unaffected.

## Mute and unmute by voice

Say only **"mute"** and your microphone mutes; say **"unmute"** and it opens again. You hear a
short falling or rising tone, the panel shows "Muted — say “unmute” to talk again", and the header
button shows 🔇. The phrase has to be everything you say: "mute the alerts in the sales channel"
is still a request for the agent. Fillers like "ok" or "please" around the phrase are fine.

Built in: *mute*, *mute the microphone*, *mute the mic*, *mute me*, *microphone off*, *mic off*,
*oprește microfonul*, *închide microfonul*, *pune pe mut* — and *unmute*, *unmute the microphone*,
*unmute the mic*, *unmute me*, *microphone on*, *mic on*, *pornește microfonul*, *activează
microfonul*, *deschide microfonul*. Activity → Settings → Voice calls → **Mute by voice** turns
the feature off or adds your own phrases (up to 10 each, comma separated).

**Where your audio goes while muted.** Saying "mute" is not the same as the **Mute** button:

- **The Mute button** stays a full mute: nothing leaves your device, and only the button unmutes.
- **A voice mute** stops the gateway from passing anything to Gemini or ChatGPT. Your microphone
  keeps sending to the gateway itself (for a ChatGPT call the browser moves the microphone from
  the WebRTC connection to the gateway for that time), where a local listener checks short
  utterances for the unmute phrase on the gateway's own server and throws the audio away. Nothing
  is stored, logged or sent to a voice provider; anything longer than five seconds is treated as
  conversation and not even transcribed. Pressing **Unmute** ends a voice mute too.

Mute is recognised in the voice provider's own transcript of what you said, so it works with both
voices and from the iPhone app. Unmute needs the gateway's local listener (below); without it a
voice mute still mutes, and the panel tells you to tap **Unmute**.

## What the agent receives, and what you hear while it works

A spoken request reaches the agent exactly as posted in the thread, followed by a short voice note
the thread does not show: the request was spoken on a call (names and numbers may be misheard;
later words correct earlier ones; ask before acting when a misheard value matters), the answer is
read aloud so its first sentence must state the outcome, and the last few things said on the call.
A follow-up like "Thursday, not Friday" therefore keeps its meaning.

While a task runs, the call keeps its latest step as a short phrase ("reading a file: meta.json",
"running a command", "searching the web" — never a command line or a URL). Ask "how is it going?"
and the voice tells you; the panel's task list shows "Agent is …" too.

## ChatGPT voice (GPT-Live)

An administrator can also offer OpenAI's GPT-Live, running on a ChatGPT sign-in the gateway already
holds for Codex. Minutes come from that ChatGPT plan's voice allowance (it renews on a rolling
window; heavier plans have more), not from an API bill, so the end summary says "ChatGPT plan
voice" instead of a dollar estimate. Everything else is the same call: the same thread binding,
logging in the conversation, tasks, summary and DM memory line.

What differs:

- **Audio goes straight between your browser and OpenAI** over WebRTC. The gateway creates the call
  with its ChatGPT sign-in and joins the call's control channel for the transcript, your requests
  and the results; no credential reaches the browser. It needs a current browser with WebRTC; the
  iPhone app and older browsers use Gemini instead.
- **GPT-Live has no tools of its own.** Whatever it cannot answer, it hands to the gateway, which
  decides: "what am I working on?" lists your conversations, numbered; "open the second one",
  "switch to the sales channel" or "open the pipeline review" moves the call (several matches come
  back as a numbered choice); "is it done?" / "how is it going?" reports the tasks; "what did the
  agent say?" reads the thread; "mark this thread done" completes it; "goodbye" hangs up.
  “Switch this thread to Codex” or “set the effort to high” stays in the call while the voice
  reads back the change. A plain yes to that read-back sends the held request to the agent, which uses its
  own `change_setting` tool (the same four settings of that one thread, in a turn you started),
  then says what it changed.
  Everything else — and anything that mixes moving with work ("switch to sales and run the
  report") — is a task for the agent in the current conversation. Say one navigation step at a
  time. These phrasings are English; in other languages your request reaches the agent as a task,
  and the dashboard still moves the call by click.
- **The voice is the ChatGPT account's own voice setting**; the gateway does not change it.
- **Voice minutes.** OpenAI does not say how much of the plan's rolling voice allowance is left, so
  the gateway counts its own ChatGPT calls per sign-in: "12 min used in the last 5 hours (3 min by
  you)". It appears in Activity → Settings → Voice calls, under the call panel when a ChatGPT call
  starts, and on the admin Calls card (with the last 7 days). If an administrator enters the plan's
  allowance per 5 hours, it also says "about 18 min left of 30 min"; once OpenAI reports the
  allowance used up, it says so and when it renews. Use of the same plan in the ChatGPT apps is not
  counted.
- This is the voice endpoint the Codex CLI uses, not a published API: OpenAI can change it without
  notice. If a ChatGPT call fails to connect, the panel shows OpenAI's reason (for example a used-up
  allowance).

The voice is also briefed about you on every call: your name and role, your open conversations,
the current thread's recent messages and your last five calls (from your own DM memory).

## Calling from a phone

The call is a web page, so it behaves like a call only as far as the phone's browser allows:

- While the call is up the page holds a **screen wake lock**, so the phone does not auto-lock
  mid-call (Chrome on Android, Safari on iOS 16.4 or later). Hiding the panel keeps the lock.
- Leaving the page no longer hangs up at once: the call is **suspended** for 45 seconds. Come back
  (unlock, return to the tab or app) and it continues; stay away and it ends with the usual
  summary, "the caller's device went away".
- For the most call-like experience on iOS, install the Activity dashboard to the home screen
  (Share → Add to Home Screen) and call from the installed app. Browsers still reserve the right
  to pause a background page; if a phone drops the call after a manual lock, note its OS version.

## Who may call, and what the voice can see

The same rule as the Dashboard button: an approved user or admin who may post in that
conversation (channel access policy, membership for private conversations). The call is admitted
when the link is minted, again at every switch, and the caller is re-checked on every audio
chunk and on hang-up.

The voice sees exactly what you see on your Activity page: **your own conversations**, never
somebody else's threads. Thread contents are read only for the conversation the call is in. For
anything beyond that — "search #sales for what Alex said about pricing" — the voice offers to
hand the search to the channel agent as a task, which then runs with that agent's own reach
(channel memory, files, agent mail). The voice never guesses what is happening elsewhere.

A setting changed by voice (step 6 above) is changed **as the caller**: the account you hold on
that conversation's chat system, with exactly the authority it has there, admitted again directly
before the write. The audit row (`thread_setting_changed`) names that account and the door
`voice`. Only settings whose rule opens the voice door can be named at all.

Tasks dispatched by voice are turns **authored by the caller** with origin `voice_call`. They are
interactive (progress, queue position) but never get the admin permission bypass, even for an
admin caller in an Admin channel: the task runs as Worker and tool requests appear as approval
cards in the thread. Open the thread in its chat system to answer them.

## Limits

- One call per person at a time (a new call replaces the previous one), at most eight calls per
  gateway, at most twenty tasks per call and three in progress per conversation (tasks in
  different conversations run in parallel; tasks in the same one wait on its queue like typed
  messages).
- The list shows up to 20 conversations per request; the voice starts with the eight most
  recent open ones and asks for more when needed.
- A call ends after 60 minutes, after five minutes without audio, on hang-up, when the voice is
  asked to end it, or when the voice service drops the connection. Closing the tab (or locking
  the phone and not coming back) ends it 45 seconds later.
- Transcripts posted to a thread are capped at roughly 2,800 characters per segment; the task
  result the voice hears is capped at 1,500 characters. Nothing is spoken that the agent did not
  produce.
- A gateway restart ends active calls without posting a summary.
- A ChatGPT call whose browser never completes the WebRTC setup is dropped after 30 seconds; the
  browser reports it is still there every 20 seconds while connected.

## Administrator setup

Settings → **Voice calls**:

- **Enable voice calls** — off by default.
- **Gemini API key** — create one in Google AI Studio (both the classic `AIza…` and the newer
  dotted `AQ.…` shapes work). The key is stored in gateway settings only: listings return
  configured / last four characters, the value is revealable only through
  `POST /api/secrets/reveal` with the admin password, and it never reaches a browser or a channel
  container. `GEMINI_API_KEY` in the daemon environment is accepted as a bootstrap fallback.
- **Voice model** — `gemini-4-live` (default), `gemini-3.8-live` or
  `gemini-2.5-flash-native-audio-preview-12-2025`. Gemini 4 Live costs the same as 3.8 Live
  ($3 / 1M audio-in tokens, $12 / 1M audio-out tokens) and starts speaking sooner. An install that
  saved 3.8 Live explicitly keeps it until an admin picks Gemini 4 Live here.
- **Voice** — one of Gemini's prebuilt voices (Kore by default).
- **Also offer ChatGPT voice (GPT-Live) on a ChatGPT sign-in** — off by default. Pick the
  **ChatGPT sign-in** (the default Codex sign-in, or any "ChatGPT sign-in" license under Settings →
  Engines; an API-key login does not work), the **ChatGPT voice model** (`gpt-live-1.1-codex` by
  default), the **Default for callers** and, optionally, the **Plan voice allowance (min per 5 h)** —
  your estimate of what the plan allows, used only to show minutes left (OpenAI does not publish
  it; leave 0 for unknown). Every caller draws on that one plan's voice allowance;
  pick a sign-in whose plan can carry your team's minutes. Voice calls work with only ChatGPT on
  (no Gemini key), except from the iPhone app.

The Activity dashboard must be reachable at the configured **Public URL** over HTTPS (browsers
only grant microphone access on secure origins). No WebSocket support is needed on the edge: the
browser sends audio as small `application/octet-stream` POSTs and receives everything over one
server-sent-events stream, the same transport the dashboard already uses. A gateway restart is
needed after the first deployment of the feature, like any server-side change.

**Unmute by voice** uses the gateway's local whisper.cpp runtime with two small models in
`~/.channelgate/models/whisper/`: `ggml-tiny.bin` (multilingual, 75 MB) and the Silero
voice-activity model `ggml-silero-v5.1.2.bin` (0.9 MB), which keeps a hum, a cough or a click from
being "heard" as the phrase. `npm run whisper:install` provisions both, checksum-verified, next to
the large model used for voice clips. Override the paths with `WHISPER_LISTENER_MODEL_PATH`
and `WHISPER_VAD_MODEL_PATH`. A check takes about 0.7 s on a CPU and at most two run at once
gateway-wide; it runs only while someone is muted by voice and only on short utterances.

## Cost and accounting

Voice minutes are billed to the Gemini API key. At the paid-tier rates of November 2026
(audio in $3 / M tokens, audio out $12 / M, text $0.75 / $4.50) a conversational minute costs
about $0.015–0.025. Each call writes one `usage` row with engine `gemini-live` and task kind
`voice-call` (audio + text tokens in and out, the estimated cost from those rates, the duration),
and every dispatched task is accounted like any other turn under the engine that ran it, task
kind `voice-task`. A ChatGPT call writes its row with engine `chatgpt-live`, cost 0 (the plan's
voice allowance pays) and the measured audio duration. `voice_call_started`, `voice_call_bound` and `voice_call_ended` events carry
the call id, thread, caller, duration, cost, conversations visited and reason.

## How it is built

The browser side is part of the versioned dashboard release (`ui/`, built into `public/ui/` by
`npm run build:ui` and served under `/ui/<revision>/`): the Activity pages are release pages that
the gateway's authenticated shell boots with the session's facts (`src/web/activity-boot.ts`;
`boot.voice` carries the worklet's release path and the sample rates while voice calls are on).
The call is a view composed into the Activity feed, not a page of its own:

- `ui/activity/call-overlay.ts` — the overlay: a docked side panel (never a modal) and the
  header's **📞 Call** button. Microphone capture through an AudioWorklet
  (`ui/activity/call-worklet.ts`, served as the release's `activity/call-worklet.js`, which the
  page's script policy admits), 120 ms batches at the call's input rate, gapless playback of the
  replies with interruption support, the screen wake lock, the suspend notice on `pagehide` (a
  keepalive request that carries the CSRF token in its `X-CG-CSRF` header; the token is never put
  in a URL), the current conversation, live transcript and task list. Its words never name a chat
  system. `ui/activity/feed/compose.ts` mounts it and wires the row and top-bar actions.
- `ui/activity/pages/calls.ts` — Activity → Calls, the person's own completed calls with the
  estimated cost, read from `GET /activity/<id>/api/calls` and `…/api/calls/<call>`; a visited
  thread is a link (`…/calls/<call>/thread/<index>`) only while the server says the person may
  still open it, on whichever chat system it lives.

The transport is unchanged and plain HTTP on the session's call routes: an SSE stream down
(`…/events`) and small `application/octet-stream` POSTs up (`…/audio`), so a deployment needs no
WebSocket support. The server-rendered pages (`src/web/activity-page.js` with
`src/web/call-overlay.js`, and `public/activity/call-history.*`) are kept only as the fallback a
retained release that does not claim a page still reaches.

- `src/gateway/voice/gemini-live.js` — the Gemini Live client: one WebSocket per connection
  (Node's built-in client, binary frames), the `setup` message (audio response, prebuilt voice,
  system instruction, function declarations with `NON_BLOCKING` where the call returns
  immediately, input and output transcription, sliding-window context compression, session
  resumption), 16 kHz PCM frames up, 24 kHz PCM parts down, usage deltas by modality, automatic
  reconnection with the resumption handle on `goAway`.
- `src/gateway/voice/calls.js` — the call manager: admission, the record in the caller's direct
  message, binding and switching (the segment said in a channel posted into the call's hub there,
  `src/gateway/conversation-hubs.ts`), the system instruction with the caller's
  recent conversations and the current thread's messages, the voice's tools (`list_conversations`
  and `search_conversations` over the caller's Activity snapshot, `switch_conversation` (a
  thread id, a channel name, or "direct messages" for the caller's own DM at its top level),
  `run_task` as a `runMessage` turn with `origin: "voice_call"` behind the thread's run queue with
  live progress, `check_tasks`, `read_thread` (the current thread, or one of the caller's own
  conversations by title or id without moving the call), `read_settings` and `change_setting`,
  `end_call`), hang-up summary,
  accounting and the DM memory line. Before a `run_task` is admitted, a question about the
  caller's own conversations ("what's in my direct messages?", "read me …") is answered from the
  list or the thread, and `src/gateway/voice/request-check.ts` holds a remark or a cut-off request
  (`sent: false`) until the caller confirms (`confirmed: true`; a ChatGPT caller's "yes").
  The Gemini briefing's second paragraph is `WHO_ANSWERS_RULE` (task versus the voice's own
  reading), mirrored in `run_task`'s description; it, the "Assume nothing" paragraph and the
  briefing's block of thread messages say that a request to check, find out or look something
  up is a task even when the answer seems to be in a message the voice has read. When the
  caller's newest transcript line is such a request (`asksAgentToCheck` in `request-check.ts`)
  and the Gemini voice calls `read_thread`, `list_conversations` or `search_conversations`
  instead of `run_task`, that call is answered once per caller line with `sendToAgent: true` and
  a note to send it with `run_task` (event `voice_read_redirected`); the gateway sends nothing
  itself, and a line `run_task` already started is not redirected. After each Gemini turn,
  `src/gateway/voice/dispatch-claim.ts` checks the voice's words since the caller last spoke:
  a claimed sending ("I have sent your request") with no `run_task` that started a task then
  (and none still being answered) gets one `[gateway]` correction per caller line and a
  `voice_dispatch_claim_corrected` event. A `read_thread` result leads with `about`, naming the
  conversation the messages come from and, for another conversation, the one the call is in.
  List results carry a `summary` (the true total, and that only a page was read) and a
  ready-to-say line per row with that row's own channel.
- `src/gateway/voice/settings-tools.ts` — the voice door of the settings layer
  (`src/gateway/settings/`): `read_settings` and `change_setting` for the thread the call is in
  (never a `personal.*` setting: that call is answered with the layer's voice refusal),
  acting as the account the conversation service admitted. While the call has no thread, both
  tools are about the conversation's default whichever scope the model sends, and every answer
  of theirs (`say`, or `error`) starts with `NOT_IN_A_THREAD`: one sentence naming the
  conversation bare, which the voice is told to say word for word. `read_settings` leads with `say`,
  one sentence naming harness, model and effort as the Activity Settings panel shows them
  (`runtimeSummaryText`), which the voice is told to say whole. It decides nothing about a setting;
  what it does decide is the confirmation. The tool has no `confirmed` argument: the first call
  prepares a plan (`prepareSettingsChange`) and returns its read-back, the plan is held on the
  call, and a second call with the same setting and value commits it only when the call is still
  bound to the same conversation, the plan is under two minutes old, no other tool was called in
  between, and the newest caller line of the transcript (`input_transcript`, the microphone
  only) that follows something the voice said after the plan passes `isConfirmation`. A line
  that is still being recognised is waited for briefly (1.5 s). The plan is used once, and the
  layer's own commit asks the admission again and refuses a stale selection.
- `src/web/activity.js` — the routes under the caller's Activity session: the dashboard with
  `?call=<conversation>[&thread=<key>]` for a conversation of any chat system (validated by
  `callTarget` in `src/web/activity-launch.ts`), `POST /:id/call/start` (bound or not),
  `GET /:id/call/:callId/events` (SSE), `POST /:id/call/:callId/audio`,
  `POST /:id/call/:callId/switch` (owner-only, CSRF-protected destination change),
  `POST /:id/call/:callId/offer` (ChatGPT: the browser's WebRTC offer in, OpenAI's answer out; up to
  96 KB) and `POST /:id/call/:callId/alive` (ChatGPT heartbeat),
  `POST /:id/call/:callId/unmute` (the Unmute button on a call muted by voice),
  `POST /:id/call/:callId/end`, and a redirect for the older standalone-page links (the
  fallback page's AudioWorklet module stays at `/activity/call-worklet.js`).
- `src/gateway/voice/providers.ts` — the provider ids, the ChatGPT models and sign-in ids, and the
  choice of provider per call (the caller's preference, the default, WebRTC capability).
- `src/gateway/voice/chatgpt-live.ts` — ChatGPT voice: resolves the chosen sign-in's access token
  through the Codex relay, creates the call (`POST https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas`,
  `openai-alpha: quicksilver=v2`, the browser's SDP offer and a `delegation: client` session) and
  joins its control channel (`wss://api.openai.com/v1/live/<call id>`): transcripts, delegations,
  speakable and commentary context (≤500-byte chunks), usage and the allowance status.
- `src/gateway/voice/delegation-router.ts` — turns a GPT-Live delegation into one of the call's
  tools (conservative; anything unclear is a task).
- `src/gateway/voice/voice-minutes.ts` — the ChatGPT voice-minute meter: one
  `voice_chatgpt_usage` event per connected call (sign-in, audio time OpenAI reported, connected
  time) and a `voice_chatgpt_limit` event when OpenAI reports the allowance used up; the meter sums
  the last 5 hours and 7 days per sign-in plus the calls still running.
- `src/gateway/voice/mute-words.ts` — the mute and unmute phrases, the caller's own ones, and the
  whole-utterance match (fillers, accents and small transcription slips tolerated).
- `src/gateway/voice/unmute-listener.ts` — the local unmute listener: an energy gate cuts the
  muted audio into utterances of 0.2–5 s, whisper.cpp (Silero VAD, then the tiny model primed with
  the phrases) transcribes each one in a private temporary directory, and the first match unmutes.
- `src/gateway/voice/voice-task.ts` — the voice note added to a spoken task and the short activity
  phrases.
- `src/gateway/reply-menu.ts` + `src/gateway/dashboard-launch.ts` + `src/web/activity-launch.ts` —
  the reply menu's **📞 Call** button on every chat system (Slack draws it in
  `src/slack/footer.js` and launches it in `src/slack/call-button.js`), who may use it
  (`replyButtonAccess`) and the private launch link.

## Incoming iPhone calls

Set up **Settings → Incoming iPhone calls** after enabling
voice calls. Supply your Apple team ID, APNs key ID, iPhone bundle ID and the private `.p8` text.
The key must support APNs VoIP for that app. Keep it on the gateway; never put it in the iPhone
bundle, source control, prompts or logs. Empty key input preserves the stored key; use Remove
stored APNs key to clear it. Enable the capability only when the companion app is ready.

In the iPhone app, sign in and turn on **Incoming calls** from the bell menu. Debug installations
register for APNs sandbox; distributed Release apps register for production and must be signed
with the corresponding production push entitlement. Tokens are not ordinary notification tokens.
Each phone lists its registration status; disabling the feature unregisters that phone.

Ask either supported engine in your conversation: **Call me in one minute about this thread.**
The `call_user` tool accepts `reason` and optional integer `in_minutes` (0–10080). Approve the
card now; the saved delayed invitation survives a restart. There is no arbitrary-recipient
parameter. The requester or an admin must confirm every call, even under Auto. This is separate
from a recurring schedule: each recurring call still needs its own approval. At most one incoming
invitation can be pending for a person. On answer, the existing voice service rechecks conversation
access and uses that person's identity. No voice session starts merely because the phone rings.

No card appears for a call that could not ring. When incoming calls are not configured, voice
calls are off, the requester has no registered iPhone, or a call is already pending for them, the
agent is told the reason immediately and nothing waits for approval. The checks run again when
the card is approved: if the call cannot be placed then (for example the phone was unregistered in
between, or Apple refuses the push), the card shows the failure and its reason.

Activity API (authenticated Activity session plus same-origin and CSRF checks for writes):

- `POST /activity/:id/api/devices`: `{platform:"ios",kind:"voip",token,bundleId,environment,name}`.
  `environment` is `sandbox` or `production`; the bundle must match administrator configuration.
- `GET /activity/:id/api/devices`: this person's device IDs/names/environment/last-seen only.
- `DELETE /activity/:id/api/devices/:deviceId`: unregister only this person's device.
- `GET /activity/:id/api/incoming-calls`: recent invitations without answer tokens.
- `DELETE /activity/:id/api/incoming-calls/:invitationId`: cancel an unstarted delayed call.
- `POST /activity/:id/call/accept` and `/call/decline`: `{token}` from the VoIP push. Owner-scoped,
  single-use and valid only while ringing (45 seconds). Accept returns the normal call/start
  result for the invitation's recorded conversation. No client-supplied conversation is trusted.

The daemon's five-second worker processes delayed invitations and notices. A schedule over one
minute late fails instead of ringing after prolonged downtime. Notices are retried on connector
failure with a doubling wait (30 seconds up to 30 minutes, counted from the ring); six hours after
the ring a notice that still cannot be posted is abandoned and recorded once in the Audit feed as
`incoming_call_notice_abandoned`. A process crash after posting a notice but before recording success may produce a
notification retry; do not treat chat notices as an exactly-once transport. Apple may also delay or
reject a push: delivery submission is not proof of receipt or answer.

TypeScript modules use erasable syntax and explicit `.ts` imports, which Node >=24.22.3 (the
gateway's floor) runs without a build step. `npm run check:types` performs strict checking; CI
also runs it on Node 24.22.3. Static/security checks inspect stripped source, and test discovery includes `.test.ts`.
Release source archives and Git-based install/update retain those source files. Container helpers
remain JavaScript: the image's closure bundler copies explicit relative imports verbatim; no new
APNs or private-key code is staged into a conversation container.

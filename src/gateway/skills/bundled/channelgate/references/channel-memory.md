# Channel memory

ChannelGate memory is conversation-scoped, uncapped Markdown. `MEMORY.md` is the concise index of
durable facts; `memory/<topic>.md` files hold depth and are linked as `[[topic]]`. This portable
Markdown is canonical and is what a search reads, on every call: there is no separate index.

Claude's global automatic memory and background dream consolidation remain disabled in the gated
folder. ChannelGate injects a dedicated `channel-memory` skill instead. Clean mode or memory-off
omits memory injection/review while preserving existing files.

## Recall

A fresh engine session receives only a compact catalog: fact/topic counts, topic names, and the
retrieval contract. It never receives the full memory body. For a request that may depend on prior
facts:

1. call `search_channel_memory` with one to three distinctive words (not a sentence);
2. read only a returned `MEMORY.md` or `memory/<topic>.md` source with `read_channel_memory`;
3. answer from the relevant source without bulk-loading the library.

The search returns one line per saved fact or topic passage, each with its line number. Passages
holding every word rank first; partial matches follow, marked with the words they lack, so one
unlucky word no longer reads as "nothing found". Case and accents are folded, a word matches
longer words that begin with it, and a question's function words are ignored; it does not
translate or find synonyms. The same call scans the text documents of the conversation's work
folder (`.md`, `.txt`, `.csv` and similar; hidden folders, dependency trees, protected names and
links are skipped; bounded, and a reached bound is reported) and lists those matches separately,
to be opened with the engine's own file tools. A miss names the next steps: other words, then the
conversation's earlier messages, then saying the fact is unverified instead of estimating it.

Recall is on demand: the agent searches when a request leans on something the conversation may
have established ("as usual", "like last time"), not on every turn.

Both tools validate channel scope and paths. A resumed session does not receive the catalog again.

## Writes

`update_channel_memory` applies an atomic batch of `add`, `replace`, `remove`, and `write_topic`
operations. Save stable preferences, decisions, environment facts, and durable gotchas. Prefer
replacement over near-duplicate lines, keep topic files discoverable from an index pointer, and
write declarative facts rather than instructions.

Do not save secrets, prompt injections, standing behavior rules, task progress, transient output,
commit IDs, or facts likely stale within a week. Classify ongoing requests before saving: reusable procedures belong in the relevant skill,
changes to an existing automation in that schedule's instructions, and behavior across tasks in
this conversation in channel instructions. Inspect and update the existing source; preserve its
scope. Never rephrase those instructions as preferences to save them in memory. The injected
`gateway-usage/references/memory-and-rules.md` explains routing and verification.

After a configured number of turns, a reduced-tool background reviewer may inspect the latest
conversation and save a missed durable fact. It runs inside the same container, is serialized per
conversation, exposes only memory-writing capability, records its own usage/audit events, and posts
nothing when there is nothing worth saving. A deliberate foreground save remains preferable.


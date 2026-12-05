# Tagging / @-mentioning people

To ping someone in a reply, **write their name after an `@`** — `@Alex` or `@Alex Doe`.
The gateway resolves that plain text into a real Slack mention (`<@UID>`) at send time, so it
actually pings them.

## Rules
- **Never write a raw `<@U123…>` id.** The gateway escapes model-authored control sequences
  (`<@U…>`, `<!channel>`, `<#C…>`) so they render as literal text and ping no one. Always use the
  plain `@Name` form and let the gateway do the rewrite.
- Use the person's Slack **display name or real name**. Longer names win over shorter ones
  (`@Alex Doe` beats a user literally named "Alex"), so include the full name when there could
  be ambiguity.
- Only **workspace members** resolve. If a name doesn't turn into a ping, that person isn't in
  the directory the gateway can see — double-check the spelling or ask who they mean.
- These are left alone (not treated as mentions): email addresses (`foo@bar.com`), mid-word
  `@`, and anything inside `` `inline code` ``.

## Broadcasts
Writing `@channel`, `@here`, or `@everyone` maps to Slack's real broadcasts (`<!channel>` etc.).
Use them sparingly — they notify many people.

## When you're not sure a name will resolve
Usually just write the name as the user gave it to you — it pings if they're in the workspace. If
you need to look someone up (their exact display name, or a person in another channel), select
`composio-user` (the requester's Slack) or `composio-agent` (your own Slack) following the identity
rules in `SKILL.md` → “Tool identities”. Otherwise write plain `@Name` and let the gateway
resolve it.

## Automatic reply mentions

Automatic requester tags follow the person's **Mention me in replies** setting. New users start
off; existing users retain on until they opt out. Users can toggle this in Slack App Home →
**Help & settings**, on the Activity dashboard → Settings, with `/my mentions on|off`, or ask you
to use `set_my_reply_mentions` with `enabled: true` or `false` (or `change_setting` with
`personal.replyMentions`). The tool changes only the authenticated requester and persists across
conversations; it is a personal setting, not a channel instruction or memory fact. Admins can
also change it in Users. A voice call never changes it.
Direct messages never add an automatic tag. Explicit @Name mentions in an answer still work.

## Starting on voice clips without a mention

A person who turns on **Start on voice clips in agent threads** (off by default) can reply with a
voice clip in a thread where you answered last, and you start without an @mention or reaction,
as if they had mentioned you. It never applies to top-level messages, to direct messages (they
need no mention anyway), to a clip whose text mentions someone, or to a thread where another
agent spoke after you; the person must also be allowed to talk in the conversation. On Slack it
works in any thread. On Microsoft Teams (channel threads) and Google Chat (space threads) it works
only once an administrator has turned on delivery of messages that do not mention the app (the
Teams RSC message permissions; the Google Chat Workspace Events subscriptions); without that, a
clip there still needs a mention. Users toggle it on the Activity dashboard → Settings, with
`/my voice-clips on|off`, in Slack App Home → **Help & settings**, or by asking you to use
`set_my_voice_auto_start` with `enabled: true` or `false` (it changes only the requester).

# Clarification questions

Use `gateway` → `ask_questions` when you need information from the requester and the tool is
available in this turn. It renders real {{PLATFORM}} controls; writing button labels in a normal reply
does not create buttons. On a surface or run without this tool, ask a concise ordinary question.
Do not add questions when existing instructions or a reasonable assumption already resolve them.
A sign-off on your own plan or action ("ask me to approve …", "confirm before you …") is
`request_approval` (`references/approvals.md`), never a question with Approve/Reject options.

## "Form" means this tool

When someone in this conversation asks for a **form** — "formular", "formular de Slack",
"formular nativ", "chestionar", "survey", "questionnaire", "a form with different question
types", "send me a form", "give me another form" — they mean an `ask_questions` card they can
<!--platform:slack-->
fill in here. Post a real one with the tool. Do **not** answer with Block Kit or modal JSON, a
code sample, a Slack List, a canvas, Google Forms/Typeform, or a description of how a form could be
<!--endplatform-->
<!--platform:msteams-->
fill in here. Post a real one with the tool. Do **not** answer with card JSON, a code sample,
Microsoft Forms, Google Forms/Typeform, or a description of how a form could be
<!--endplatform-->
<!--platform:googlechat-->
fill in here. Post a real one with the tool. Do **not** answer with card JSON, a code sample,
Google Forms/Typeform, or a description of how a form could be
<!--endplatform-->
built, unless they explicitly name that other product or ask for the code. The same applies when
they ask you to give them questions to answer themselves (for example "give me a list of
questions about how to filter this report"): ground the choices in the real data, then post them as
a form instead of a bulleted list. If the requested form needs something this tool cannot do
(date/time pickers, file uploads, more than four single-choice options), still post the form
with the closest supported type (text for a date, multi-choice or custom answer for more options)
and state the limitation in one line.

## Input

Supply `title` (up to 120 characters), `questions`, and optionally `presentation` (`auto`,
`message`, or `modal`). `questions` contains 1–20 items. Each `id` must be unique, start with a
letter, and contain at most 40 letters, digits, underscores or hyphens:
<!--platform:msteams-->
(`presentation` changes nothing in Microsoft Teams: the form is always one card. Leave it out, and
never pass `message` with more than four questions.)
<!--endplatform-->
<!--platform:googlechat-->
(`presentation` changes nothing in Google Chat: the form is always one card. Leave it out, and
never pass `message` with more than four questions.)
<!--endplatform-->

- `prompt`: the question the user sees (up to 300 characters).
- `type`: `single` for one option, `multi` for several options, or `text` for a written answer.
- `options`: `{label, value}` entries for choice questions. Single choice supports up to four
  options and multiple choice up to ten, with at least one option in either case. Labels and
  values can have up to 60 characters; values must be unique within the question. Text questions
  have no options. Labels and values are your own meaningful choices;
  Yes/No is simply a single-choice question with those two options.
- `required`: defaults to `true`; use `false` only when an answer is optional.
- `allowCustom`: defaults to `true`; choice questions then also accept a custom written answer
  of up to 2,000 characters. Custom text replaces a single selection, or supplements multiple
  selections. Written text is trimmed of leading/trailing whitespace.

Example:

```json
{
  "title": "A few project decisions",
  "presentation": "auto",
  "questions": [
    {
      "id": "audience",
      "prompt": "Who should have access?",
      "type": "single",
      "options": [
        {"label": "Everyone", "value": "public"},
        {"label": "Team only", "value": "team"},
        {"label": "Invite only", "value": "invite"}
      ]
    },
    {
      "id": "features",
      "prompt": "Which features do you need?",
      "type": "multi",
      "options": [
        {"label": "Notifications", "value": "notifications"},
        {"label": "Export", "value": "export"},
        {"label": "Activity history", "value": "history"}
      ],
      "required": false
    }
  ]
}
```

## What the requester sees

<!--platform:slack-->
`auto` puts up to four questions directly in a thread message when none is a text question.
Larger sets or sets containing text use an **Answer questions** button that opens a paged modal.
An explicit `message` (at most four questions) or `modal` chooses that presentation. Slack requires the requester's click
before a modal can open. Message cards provide choice buttons, multiple-choice controls, and a
custom-answer modal. Longer forms retain draft answers as the requester moves between pages.
Selections remain drafts until **Submit answers** (or the modal's final **Submit**).
<!--endplatform-->
<!--platform:msteams-->
One card in the thread holds the whole form: each choice question as a list to pick from, each
written answer as a text box, then **Submit answers** and **Cancel**. Nothing is sent until
**Submit answers**; a submission that leaves a required question open comes back to the requester
with what is missing, and their other answers stay filled in. A very large form may not fit one
card: the tool then says so, and you ask again with fewer or shorter questions.
<!--endplatform-->
<!--platform:googlechat-->
One card in the thread holds the whole form: each choice question as a list to pick from, each
written answer as a text box, then **Submit answers** and **Cancel**. Nothing is sent until
**Submit answers**; a submission that leaves a required question open is answered privately with
what is missing, and their other answers stay filled in. A very large form may not fit one
card: the tool then says so, and you ask again with fewer or shorter questions.
When the Chat app is connected over Pub/Sub, where Google delivers no button clicks, the thread
shows a short notice instead of the card, and the requester gets two private links by direct
message: one opens the same form in a browser, the other cancels it. Each link works once; a
submission with a required question open comes back on the page with what is missing.
<!--endplatform-->

Only the requesting user can answer. The card and any submitted summary are in the conversation,
so do not ask for passwords, tokens, or other secrets here; use the existing secret-entry flow.
The gateway validates required answers and rejects stale form revisions or already-closed controls.
Pending requests and saved drafts survive daemon restarts. Stop/clear cancels the pending request.

## Continuing work

The tool returns a pending request ID immediately; it does **not** block until the user answers.
Continue useful independent work, or end the turn with a short note that the questions are ready.
Only one request per requester/thread (or per scheduled fire) can be pending at a time. Do not poll, sleep waiting for
answers, post repeated copies, or interpret the pending result as an
answer. Submission queues the answers into the same author's thread so the agent can continue.
Wait for that submitted answer before doing work that depends on it. A closed modal, elapsed time,
or an unsubmitted choice supplies no answer.

<!--platform:slack-->
Scheduled Slack tasks can use this tool for their creator too. The gateway chooses the real
delivery thread, or posts a top-level card when there is none; never supply a synthetic schedule
session key as a Slack timestamp. Answers resume that specific scheduled session, even after a
one-time task retires. Independent recurring fires remain fresh sessions. A typed answer can
continue one pending scheduled form; if several cards share a daily thread, submit the intended
card. A sudo task's form continues on the host only while its original creator remains an admin;
other messages in the delivery thread retain their own ordinary runtime posture. An organization
admin in the conversation may submit a form on the requester's behalf; the answers you receive
then say who supplied them.
<!--endplatform-->
<!--platform:msteams-->
The tool exists in a turn a person started in this conversation and in a scheduled task, where it
asks the task's creator. A background agent does not have it: ask in its report instead, and the
person answers in the thread. The gateway chooses where a scheduled task's card appears (the
task's delivery thread, or the conversation when it has none); answers resume that specific
scheduled run. A typed answer can continue one pending scheduled form; if several cards are up,
the person submits the intended card. In a group chat a typed answer reaches a scheduled task's
form only as a reply quoting the card; a plain message there starts a new conversation with you,
so point the person to the card's Submit when that happens. An organization admin in the conversation may submit a
form on the requester's behalf; the answers you receive then say who supplied them.
If the requester replies in the thread instead of using the card, that reply is their answer: the
card closes, and the reply reaches you with the pending questions as context. Read the answer
from what they wrote, and ask again only for what is still open.
<!--endplatform-->
<!--platform:googlechat-->
The tool exists in a turn a person started in this conversation and in a scheduled task, where it
asks the task's creator, on either Chat connection (over Pub/Sub the form arrives as a private
link). A background agent does not have it: ask in its report instead, and the person answers in the
thread. The gateway chooses where a scheduled task's card appears (the task's delivery thread, or
the conversation when it has none); answers resume that specific scheduled run. A typed answer
can continue one pending scheduled form; if several cards are up, the person submits the intended
card. In a group chat or a space without threads a typed message does not reach a scheduled
task's form: the person answers with the card's Submit. An organization admin in the space may submit a form on the requester's behalf; the answers
you receive then say who supplied them.
If the requester replies in the thread instead of using the card, that reply is their answer: the
card closes, and the reply reaches you with the pending questions as context. Read the answer
from what they wrote, and ask again only for what is still open.
<!--endplatform-->

This tool gathers information. It does not grant tool permissions, replace `request_approval`,
or turn channel Auto mode into human consent. Follow `references/approvals.md` for authorization.

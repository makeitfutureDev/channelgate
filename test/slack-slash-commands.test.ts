// Slack's registered slash commands, held to each other: what `/help` calls a registered command,
// what slack-app-manifest.json registers, what src/slack/handlers/commands.ts has a handler for, and the one
// list the guide is built from (src/slack/slash-commands.ts). Before this file the guide named
// `/status` (the manifest registers `/status-cg`) and left out `/home`.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { HELP_TEXT } = await import("../src/slack/help.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { SLACK_SLASH_COMMANDS, SLACK_SLASH_COMMANDS_ADDED_LATER, slackSlashCommandsGuide } = await import("../src/slack/slash-commands.ts");

type SlashCommand = { command: string; description: string; usage_hint?: string; should_escape: boolean; url: string };
const manifest = JSON.parse(readFileSync(new URL("../slack-app-manifest.json", import.meta.url), "utf8"));
const registered: SlashCommand[] = manifest.features.slash_commands;
const names = registered.map((entry) => entry.command);
const entryOf = (name: string): SlashCommand => registered.find((entry) => entry.command === name) as SlashCommand;
const backticked = (text: string): string[] => [...text.matchAll(/`(\/[a-z0-9_-]+)`/g)].map((match) => match[1]);

// The one sentence of the guide that says which commands Slack itself registers.
function guideRegisteredCommands(): string[] {
  const sentence = /The registered (.+?) Slack commands run at conversation top level without a mention/.exec(HELP_TEXT);
  assert.ok(sentence, "the guide says which commands are registered slash commands");
  return backticked(sentence[1]);
}

test("every command /help calls a registered Slack command is in the manifest, and the other way round", () => {
  const said = guideRegisteredCommands();
  assert.deepEqual(said.filter((name) => !names.includes(name)), [], "the guide calls a command registered that the manifest does not register");
  assert.deepEqual(names.filter((name) => !said.includes(name)), [], "the manifest registers a command the guide does not call registered");
  assert.equal(new Set(said).size, said.length, "no command is named twice");
  assert.equal(HELP_TEXT.split("The registered ").length, 2, "the guide says it once");
});

test("the guide's list is the manifest's, in its order, and every entry has a handler", () => {
  assert.deepEqual([...SLACK_SLASH_COMMANDS], names);
  assert.ok(HELP_TEXT.includes(slackSlashCommandsGuide()), "the guide carries the sentence built from the list");
  const app = readFileSync(new URL("../src/slack/handlers/commands.ts", import.meta.url), "utf8");
  const handled = [...app.matchAll(/app\.command\("(\/[a-z0-9_-]+)"/g)].map((match) => match[1]);
  for (const name of names) assert.ok(handled.includes(name), `${name} has a handler`);
  // A handler the manifest does not list is one of these two, each kept on purpose: `/status` for
  // an app that registered the report under that name, `/engine` as the pointer to `/model`.
  assert.deepEqual(handled.filter((name) => !names.includes(name)).sort(), ["/engine", "/status"]);
});

test("the manifest's slash commands follow the fields Slack's import accepts", () => {
  // Names Slack keeps for itself: an import with one of them is rejected.
  const builtIn = new Set(["/status", "/remind", "/who", "/me", "/msg", "/dm", "/invite", "/join", "/leave", "/away", "/active", "/dnd",
    "/feed", "/apps", "/archive", "/call", "/collapse", "/expand", "/kick", "/remove", "/mute", "/open", "/rename", "/search", "/shortcuts",
    "/shrug", "/star", "/topic", "/feedback", "/huddle", "/prefs", "/keys"]);
  assert.equal(new Set(names).size, names.length, "no command twice");
  for (const entry of registered) {
    assert.match(entry.command, /^\/[a-z0-9_-]{1,31}$/, entry.command);
    assert.ok(!builtIn.has(entry.command), `${entry.command} is Slack's own command`);
    assert.ok(entry.description.trim().length > 0 && entry.description.length <= 100, `${entry.command} description`);
    assert.equal(entry.should_escape, false, `${entry.command} should_escape`);
    assert.equal(new URL(entry.url).protocol, "https:", `${entry.command} url`);
    const extra = Object.keys(entry).filter((key) => !["command", "description", "usage_hint", "should_escape", "url"].includes(key));
    assert.deepEqual(extra, [], `${entry.command} has only the fields a slash command takes`);
    if ("usage_hint" in entry) assert.ok(typeof entry.usage_hint === "string" && entry.usage_hint.length > 0 && entry.usage_hint.length <= 1000, `${entry.command} usage hint`);
  }
});

test("/license and /effort are registered with the shape of /model, and their hints are the typed grammar", () => {
  const model = entryOf("/model");
  const grammar = new Map(COMMANDS.help("platform-ingest").map((command) => [command.name, String(command.line || "")]));
  for (const name of ["/model", "/license", "/effort"]) {
    const entry = entryOf(name);
    assert.ok(entry, `${name} is in the manifest`);
    assert.deepEqual(Object.keys(entry), Object.keys(model), `${name} has /model's fields, in its order`);
    assert.equal(entry.should_escape, model.should_escape);
    assert.equal(entry.url, model.url);
    // The hint is what the registry declares for the typed command, in ASCII (Slack shows it in the composer).
    const typed = grammar.get(name.slice(1)) || "";
    assert.ok(typed.startsWith(`${name} `), `${name} is a typed command with a grammar`);
    assert.equal(entry.usage_hint, typed.slice(name.length + 1).replaceAll("…", "..."), `${name} usage hint`);
  }
});

test("the guide is truthful on an app that was not updated: the newer commands are named with the typed way round", () => {
  const sentence = /\. ((?:`\/[a-z-]+`(?:, | and )?)+) are newer than some installed Slack apps: ([^\n]+)/.exec(HELP_TEXT);
  assert.ok(sentence, "the guide says which registered commands an older app lacks");
  assert.deepEqual(backticked(sentence[1]), [...SLACK_SLASH_COMMANDS_ADDED_LATER]);
  assert.deepEqual(backticked(sentence[1]), ["/license", "/effort"]);
  assert.match(sentence[2], /not a valid command/);
  assert.match(sentence[2], /re-imports the app manifest once/);
  assert.match(sentence[2], /typed after a mention, as in `@agent \/effort high`/);
  for (const name of SLACK_SLASH_COMMANDS_ADDED_LATER) assert.ok(names.includes(name), `${name} is in the manifest`);
  // "Works typed after a mention" is true only while the Slack pipeline serves the typed command.
  const typedOnSlack = COMMANDS.help("slack-pipeline").map((command) => `/${command.name}`);
  for (const name of SLACK_SLASH_COMMANDS_ADDED_LATER) assert.ok(typedOnSlack.includes(name), `${name} is a typed command on Slack`);
});

test("the typed /model, /license and /effort are not Slack's alone: Microsoft Teams and Google Chat serve them", () => {
  const served = COMMANDS.help("platform-ingest").map((command) => command.name);
  for (const name of ["model", "license", "effort"]) assert.ok(served.includes(name), `/${name} on the shared ingest`);
});

test("the install notes name every registered command and say how an existing app gets the newer ones", () => {
  const install = readFileSync(new URL("../INSTALL.md", import.meta.url), "utf8");
  const section = install.slice(install.indexOf("## 4. Create the Slack app"), install.indexOf("## 5. "));
  for (const name of names) assert.ok(section.includes(`\`${name}\``), `INSTALL.md section 4 names ${name}`);
  assert.match(section, /Upgrade note: `\/license` and `\/effort` \(once per Slack app\)/);
  assert.match(section, /Re-import the manifest/);
  assert.match(section, /add the two by hand/);
  assert.match(section, /keep working as typed messages after a mention/);
});

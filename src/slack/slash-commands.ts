// Slack's registered slash commands: the names a Slack app itself lists (`features.slash_commands`
// in slack-app-manifest.json) and Bolt hands to a handler in app.js. Everything else typed with a
// slash is an ordinary message the pipeline reads (`@agent /help`).
//
// ONE list. The guide (`/help`, ./help.js) names exactly these as registered, and
// test/slack-slash-commands.test.ts holds the list, the manifest and the handlers to each other,
// so a command added to one and forgotten in another fails a test instead of reaching a person as
// a guide that promises a command Slack answers "not a valid command" to.
//
// The gateway cannot ask Slack which of them an installed app really lists: no documented bot-token method
// returns an app's slash commands (the manifest export needs an app configuration token the
// gateway does not hold). So the guide states the condition in words for the commands that are
// newer than some installed apps, instead of guessing.

/** In the manifest's order. */
export const SLACK_SLASH_COMMANDS: readonly string[] = Object.freeze([
  "/menu", "/stop", "/status-cg", "/secrets", "/model", "/license", "/effort", "/home",
]);

/**
 * Listed by the manifest later than the rest (0.7.1): an app created from an earlier manifest
 * lacks them until its operator re-imports the manifest or adds them by hand (INSTALL.md,
 * section 4). The typed forms need no Slack app change.
 */
export const SLACK_SLASH_COMMANDS_ADDED_LATER: readonly string[] = Object.freeze(["/license", "/effort"]);

const code = (name: string): string => `\`${name}\``;
const series = (names: readonly string[], last: string): string =>
  names.length < 2 ? names.map(code).join("") : `${names.slice(0, -1).map(code).join(", ")}${last}${code(names[names.length - 1])}`;

/** What the guide says about them, built from the lists above. */
export function slackSlashCommandsGuide(): string {
  const later = SLACK_SLASH_COMMANDS_ADDED_LATER;
  return `The registered ${series(SLACK_SLASH_COMMANDS, ", and ")} Slack commands run at conversation top level without a mention `
    + "(some apps list `/status-cg` as `/status`); typed there, `/model`, `/license` and `/effort` are about the conversation's default. "
    + `${series(later, " and ")} are newer than some installed Slack apps: where Slack answers that one of them is not a valid command, `
    + "this app has not been updated yet (its operator re-imports the app manifest once), and until then it works typed after a mention, as in `@agent /effort high`.";
}

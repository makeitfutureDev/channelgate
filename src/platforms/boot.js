// Bringing the non-Slack transports up, and keeping them connectable at runtime.
//
// Each platform gets a manager (connect/disconnect/snapshot) and registers itself in live.js, which
// is what makes `adapter.createConnector()` hand back a real connector instead of the throwing null
// one. Nothing here knows how a turn runs — that is ingest.js — and nothing in ingest.js knows how
// bytes reach a surface. The seam holds in both directions.
import { createTransportManager } from "./manager.js";
import { registerTransport } from "./live.js";
import { createIngest } from "./ingest.js";
import { requirePlatform } from "./registry.js";
import { createGoogleAuth } from "./googlechat/auth.js";
import { createChatApi } from "./googlechat/api.js";
import { createGoogleChatConnector } from "./googlechat/connector.js";
import { startGoogleChat } from "./googlechat/transport.js";
import { createGoogleChatControls } from "./googlechat/controls.js";
import { createGoogleChatThreadForks } from "./googlechat/thread-forks.js";
import { googleChatConnectionCapabilities } from "./googlechat/connection.ts";
import { createGoogleChatCodeSpaces, createCodeSpaceApi, CODE_SPACE_SCOPES } from "./googlechat/code-spaces.ts";
import { createTeamsAuth } from "./msteams/auth.js";
import { createTeamsApi } from "./msteams/api.js";
import { createTeamsConnector } from "./msteams/connector.js";
import { createTeamsThreadForks } from "./msteams/thread-forks.ts";
import { createTeamsControls } from "./msteams/controls.js";
import { startTeams, botIdFor } from "./msteams/transport.js";
import { LOOP_STOP_HINT } from "./session-controls.ts";

// The connector is built BEFORE the transport starts, on purpose: a Pub/Sub pull can deliver its
// first event inside start(), and an ingest that does not exist yet would drop that message. Wiring
// it up front means the very first message is answerable.
async function startGoogleChatTransport(config, log, { onFatal } = {}) {
  const { getMentionReactions, googleChatEventsEndpoint } = await import('../config/settings.js');
  // This connection's capabilities: buttons and dialogs only over the HTTP endpoint. The connector
  // carries them, and the adapter's live capabilities read them back from it.
  const capabilities = googleChatConnectionCapabilities(requirePlatform("googlechat").capabilities, config);
  const auth = createGoogleAuth({ serviceAccount: config.serviceAccountJson });
  const api = createChatApi({ auth });
  const connector = createGoogleChatConnector({ auth, capabilities, api, botUserId: config.botUserId,
    actionEndpoint: googleChatEventsEndpoint, log });
  const controls = createGoogleChatControls({ connector, log });
  connector.shareFile = controls.shareFile;
  connector.recordUser = controls.recordUser;
  // The same lanes serialize the daemon-driven turns of agent mail (gateway/agent-mail.js) with the
  // people writing in that thread, and let /stop reach them.
  connector.conversationLanes = controls.conversation;
  connector.loopStopHint = LOOP_STOP_HINT;
  // Thread forks share the same session lanes, so a fork waits for (and holds) its source session.
  const forks = createGoogleChatThreadForks({ connector, conversation: controls.conversation, log });
  connector.threadForkRefusal = forks.refusal;
  connector.runThreadForks = forks.runApproved;
  // Code spaces (`codeChannels: "space"`): the app-scope client is minted lazily on its OWN token,
  // so an unapproved scope fails only this feature; the operator's switch is read live.
  const { resolveGoogleChatConfig } = await import('../config/settings.js');
  let codeSpaceApi = null;
  connector.codeChannels = createGoogleChatCodeSpaces({ connector, log,
    enabled: () => resolveGoogleChatConfig().codeSpaces === true,
    appApi: () => (codeSpaceApi ||= createCodeSpaceApi({ auth: createGoogleAuth({ serviceAccount: config.serviceAccountJson, scopes: [...CODE_SPACE_SCOPES] }) })) });
  connector.settleFork = forks.settle;
  const onCommand = async (args) => await forks.guard(args) || await forks.command(args) || controls.onCommand(args);
  // One set of live session lanes: the queue card's Steer interrupts the run this ingest owns.
  const ingest = createIngest({ connector, log, onCommand, controls: controls.conversation, queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch });
  // An accepted click on the harness-switch card runs its waiting message again through this ingest.
  connector.rerunTurn = (message, options) => ingest(message, options);
  return startGoogleChat({
    ...config,
    capabilities,
    onMessage: (message, options) => options?.fork ? forks.runChild(ingest, message, options) : ingest(message, options),
    getActivationReactions: () => getMentionReactions('googlechat'),
    getTextTriggers: () => resolveGoogleChatConfig().textTriggers,
    onCard: controls.onCard,
    onDialog: controls.onDialog,
    onStop: controls.stop,
    onFatal,
    log,
    deps: { auth, api, connector },
  });
}

async function startTeamsTransport(config, log) {
  const { getMentionReactions, getTeamsMentionReactionsUpdatedAt, resolveTeamsConfig } = await import('../config/settings.js');
  const capabilities = requirePlatform("msteams").capabilities;
  const auth = createTeamsAuth({ clientId: config.appId, clientSecret: config.appPassword, tenantId: config.tenantId });
  const api = createTeamsApi({ auth });
  const connector = createTeamsConnector({
    auth, capabilities, api, botId: botIdFor(config.appId), tenantId: config.tenantId, log,
  });
  const controls = createTeamsControls({ connector });
  connector.shareFile = controls.shareFile;
  // The session lanes also hold scheduled loop ticks (scheduler.js), so a tick waits for a running
  // request, a request waits for a running tick, and /stop reaches both.
  connector.conversationLanes = controls.conversation;
  connector.loopStopHint = LOOP_STOP_HINT;
  // One set of live session lanes: the queue card's Steer interrupts the run this ingest owns.
  const forks = createTeamsThreadForks({ connector, conversation: controls.conversation, log });
  connector.threadForkRefusal = forks.refusal;
  connector.runThreadForks = forks.runApproved;
  connector.settleFork = forks.settle;
  const onCommand = async args => await forks.guard(args) || await forks.command(args) || controls.onCommand(args);
  const ingest = createIngest({ connector, log, onCommand, controls: controls.conversation, queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch });
  // An accepted click on the harness-switch card runs its waiting message again through this ingest.
  connector.rerunTurn = (message, options) => ingest(message, options);
  const onMessage = (message, options) => options?.fork ? forks.runChild(ingest, message, options) : ingest(message, options);
  return startTeams({ ...config, capabilities, getActivationReactions: () => getMentionReactions('msteams'), getActivationVersion: getTeamsMentionReactionsUpdatedAt, getMeetingTranscriptSettings: () => resolveTeamsConfig().meetingTranscripts, onMessage, onInvoke: controls.onInvoke, onStop: controls.stop, log, deps: { auth, api, connector } });
}

export function createPlatformTransports({ slack, log = console } = {}) {
  // Slack retains its existing lifecycle manager, but also supplies the live connector seam
  // used by read-only agent discovery. Resolve the CURRENT client on every access so a
  // disconnect or credential rotation can never retain an old metadata/membership reader.
  if (slack) registerTransport("slack", {
    snapshot: () => slack.snapshot(),
    // The workspace client itself, for the Slack modules that need more than the connector.
    getClient: () => (slack.snapshot().connected ? slack.getClient() : null),
    getConnector: () => {
      const client = slack.snapshot().connected ? slack.getClient() : null;
      const adapter = requirePlatform("slack");
      return client ? adapter.createConnector(client, { capabilities: adapter.capabilities, teamId: slack.snapshot().teamId || "" }) : null;
    },
  });
  const googlechat = createTransportManager({ platform: "googlechat", log, start: (config, lifecycle) => startGoogleChatTransport(config, log, lifecycle) });
  const msteams = createTransportManager({ platform: "msteams", log, start: (config) => startTeamsTransport(config, log) });
  registerTransport("googlechat", googlechat);
  registerTransport("msteams", msteams);
  return { googlechat, msteams };
}

// Connect whatever is configured. Never throws: a bad Google key must not stop the daemon from
// coming up, exactly as a bad Slack token does not — the failure is captured in the manager's
// snapshot and shown on the Settings page.
export async function connectConfiguredPlatforms(transports, { log = console } = {}) {
  const { hasGoogleChatConfig, resolveGoogleChatConfig, hasTeamsConfig, resolveTeamsConfig, teamsMessagingEndpoint } =
    await import("../config/settings.js");

  if (hasGoogleChatConfig()) {
    const snapshot = await transports.googlechat.connect(resolveGoogleChatConfig());
    log.log?.(`[googlechat] ${snapshot.connected ? snapshot.detail || "connected" : `not connected — ${snapshot.error || "unknown error"}`}`);
  }
  if (hasTeamsConfig()) {
    const snapshot = await transports.msteams.connect(resolveTeamsConfig());
    log.log?.(`[msteams] ${snapshot.connected ? snapshot.detail || "connected" : `not connected — ${snapshot.error || "unknown error"}`}`);
    // Outbound-only is a real state on this surface and an easy one to miss: the bot answers
    // nothing because Azure has nowhere to deliver to, not because it is broken.
    if (snapshot.connected && !teamsMessagingEndpoint()) {
      log.warn?.("[msteams] WARNING: no public URL is set, so Azure has no endpoint to deliver messages to. Set it in Settings → Public URL and register <url>/api/teams/messages in the Azure bot.");
    }
  }
}

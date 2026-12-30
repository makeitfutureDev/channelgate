// The resolved target is the one source of access facts for both the operating guide and each
// attempt prompt. Never infer mounts from the author role or from a previous conversation turn.
import path from "node:path";
import { realpathSync } from "node:fs";
import { gatewayRoot, dbFile } from "../config/paths.js";
import { networkEnforcedFor } from "../engines/network-policy.js";
import { describeExtraFolders, extraFolderDirectories } from "./extra-folders.js";
import { agentSshDir } from "../config/agent-ssh.js";
import { describePidsUse } from "../runtimes/container/pids-pressure.js";
import { MODE_NOTES, READ_ONLY_FILE_TOOLS, READ_ONLY_SHELL_READS, autoNote } from "./modes.js";

function canonicalHostPath(value) {
  try { return realpathSync(value); } catch { return path.resolve(value); }
}

function containsPath(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

// Describe reachability from resolved mounts without disclosing an unmounted host path. This
// is explanatory metadata, not an authorization decision or a new source of mount policy.
function hostPathMounted(mounts, hostPath) {
  const candidate = canonicalHostPath(hostPath);
  return mounts.some((mount) => {
    if (!["bind", "bind-file"].includes(mount.type) || !path.isAbsolute(mount.source || "") || !path.isAbsolute(mount.target || "")) return false;
    const source = canonicalHostPath(mount.source);
    if (mount.type === "bind-file" ? source !== candidate : !containsPath(source, candidate)) return false;
    const containerPath = path.join(mount.target, path.relative(source, candidate));
    return !mounts.some((mask) => mask.kind === "mask" && path.isAbsolute(mask.target || "")
      && containsPath(mount.target, mask.target) && containsPath(mask.target, containerPath));
  });
}

export function gatewayStoreAccessNote(target) {
  if (target?.backend === "host") {
    return "Host gateway runtime directory: **directly accessible**. Host gateway database: **directly accessible**. This is a sudo-host run under the daemon OS account, not a container mount. Never print credentials or database contents as proof.";
  }
  const mounts = target?.container?.mounts;
  const state = Array.isArray(mounts)
    ? `Host gateway runtime directory: **${hostPathMounted(mounts, gatewayRoot()) ? "mounted" : "not mounted"}**. Host gateway database: **${hostPathMounted(mounts, dbFile()) ? "mounted" : "not mounted"}**.`
    : "Host gateway runtime directory and database visibility are unknown because no resolved mount list was supplied.";
  return state + " Container-local /opt/channelgate and /home/agent configuration or engine state, and parent directory scaffolding around a bind mount, are not evidence of access to the host gateway store. Base any access answer on the resolved mount facts above; a mounted path still follows this attempt's tool permissions. Never print credentials or database contents as proof.";
}

function cleanModeNote(clean) {
  if (clean === true) {
    return "Clean mode for this attempt: **enabled**. The gateway intentionally omits all MCP servers (including gateway control, composio-user and composio-agent), every skill (organization, channel and personal skills, the gateway-usage operating guide and the harness's own built-in skills), injected channel-memory recall, and per-channel environment secrets. When asked about those missing capabilities, explain that Clean mode makes these capabilities unavailable in this run. This is not a broken connection, missing login, or configuration fault; do not suggest reconnecting accounts to fix the deliberate omission. Only engine-bundled baseline tools may remain. Clean mode does not itself change the resolved mounts or establish network isolation.";
  }
  if (clean === false) {
    return "Clean mode for this attempt: **disabled**. Clean mode is not suppressing optional capabilities for this attempt. This does not prove that any optional account is configured or connected; inspect the actually exposed tools and their results before making that claim.";
  }
  return "Clean mode for this attempt is unknown because the resolved run mode was not supplied. Do not infer it from missing tools alone.";
}

// The conversation's Mode and Auto switches as THIS attempt runs them, beside the Clean and network
// lines. A resumed Claude Code session keeps the instruction file's managed block from the turn it
// started on (engines/contract.js `resumeKeepsInstructions`), so without this a switch changed
// mid-thread was answered with its old value; the per-attempt fact supersedes that copy.
//
// `shellReads`: the harness reads files through its shell (engine fact `readsFilesWithShell`), so
// Read-only tells it to read with read-only commands rather than with file tools it does not have.
// `heldReadOnly`: this request runs read-only whatever the conversation's switches are (a side
// question, a `/plan`, `/learn` or `/doctor` review), so the switches the instruction file lists
// are named as the conversation's, not this request's.
export function postureSwitchesNote(mode, autoMode, { shellReads = false, heldReadOnly = false } = {}) {
  if (!Object.hasOwn(MODE_NOTES, mode || "") || typeof autoMode !== "boolean") {
    return "Mode and Auto for this attempt are unknown because the resolved switches were not supplied. Do not infer them from earlier turns or from the tools you see.";
  }
  return `Mode for THIS attempt: **${mode}** — ${MODE_NOTES[mode]}. Auto for THIS attempt: **${autoMode ? "on" : "off"}** — ${autoNote(autoMode)}. `
    + (mode === "read" && !autoMode ? `${shellReads ? READ_ONLY_SHELL_READS : READ_ONLY_FILE_TOOLS} ` : "")
    + (heldReadOnly
      ? "This request is held read-only and without skills or connectors whatever this conversation's switches are: the Mode, Auto and Clean values in the gateway instructions are the conversation's own and still apply to its other turns, not to this one. These facts supersede them for this request."
      : "These are this conversation's current switches; they supersede earlier turns and any earlier copy of the gateway instructions in this session.");
}

export function agentSshAccessNote(target) {
  const mount = target?.container?.mounts?.find((entry) => entry.kind === "agent-ssh");
  const dir = target?.backend === "host" ? agentSshDir() : mount?.target;
  if (!dir) return "";
  return `Shared outbound SSH identity: use \`${dir}/id_ed25519\` with \`ssh -i\` and \`IdentitiesOnly=yes\`. `
    + `When asked for the agent's public key to install on a server, read and return \`${dir}/id_ed25519.pub\`; this is the same key in every channel on this gateway. `
    + "Do not generate a channel-specific replacement or fall back to another key if it is missing; report the missing shared mount. Never print, upload or share the private key. "
    + (mount ? "The keypair directory is mounted read-only; the rest of HOME remains channel-specific. " : "")
    + "The key does not grant network access or approve a server. Follow this channel's current network and SSH destination policy.";
}

function networkPolicyNote(allowNetwork, { host = false, enforced = false, rawNetwork = false } = {}) {
  if (typeof allowNetwork !== "boolean") {
    return "Network policy for this attempt is unknown because the resolved policy was not supplied. Do not infer network permission from earlier turns or successful requests.";
  }
  const policy = allowNetwork
    ? "Outbound requests are permitted by the channel network switch, subject to this attempt's other tool permissions and the user's requested scope. There is no per-domain allow-list."
    : "Do not make outbound requests. When a request needs the network, explain that the current policy is off and that no fresh request was made. Do not present an earlier response as a fresh network result.";
  const enforcement = host
    ? "This direct host process has the daemon account's ordinary network reachability; the switch is an instruction to the engine, not an OS-level egress filter."
    : enforced
      ? "The switch is ENFORCED: this container has no network of its own. Every outbound request goes through the gateway's egress proxy (HTTPS_PROXY). "
        + "With Allow network OFF, only engine endpoints and this conversation's selected remote MCP connectors are admitted. The proxy refuses other destinations with HTTP 403 `network-off`. Report the refusal without retrying around it. "
        + "With Allow network ON, public destinations are admitted. Private and loopback destinations are blocked by default; an organization admin can approve an exact host and port pinned to a private or loopback address for this channel. Cloud-metadata addresses remain blocked. "
        + "Raw sockets (ssh, database protocols) go through the same proxy as a CONNECT tunnel only while the switch is on, to github.com:22 or a destination approved for this channel (channel_hosts with action allow_ssh for public SSH, or a configured raw or private destination). "
        + "The switch is advisory, not enforced, only in three other setups, none of which applies to this attempt: the gateway-wide legacy open-bridge egress mode, a channel an admin gave raw bridge network beside the proxy (rawNetwork), and a `/sudo` direct-host thread."
      : rawNetwork
        ? "The switch is advisory for this container: an admin gave it the raw bridge network beside the egress proxy, so a tool that ignores HTTPS_PROXY can still connect directly."
        : "The switch is advisory, not container egress enforcement: this container is on the open bridge network (the gateway's legacy egress mode), and an engine may impose its own additional restrictions.";
  const proof = enforced ? "" : " An off policy does not prove that a connection is technically blocked.";
  return `Network policy for THIS attempt: **${allowNetwork ? "on" : "off"}**. This current network policy supersedes earlier turns and cached results. ${policy} ${enforcement}${proof}`;
}

// What the operator-home mount hides (src/runtimes/container/operator-home-masks.ts). One sentence,
// shared by the per-attempt note; the guide reference says the same in prose.
export const OPERATOR_HOME_MASK_SUMMARY = "Masked inside it (an empty directory, an empty read-only file, a missing file, or permission denied): the container engine's storage and the gateway's own credential stores — the gateway config directory (settings.json, the egress CA key, DR and service-account keys, the daemon IPC secret), its engine homes and license sign-ins, update snapshots, the backup key, the daemon's `.env`/`service.env`, the operator's Claude `.credentials.json` and Codex `auth.json` login files (their session histories stay visible), and any Antigravity or Google Cloud sign-in the operator made on the host (Antigravity's `antigravity-oauth-token`, `~/.config/antigravity/` and global `mcp_config.json`; gcloud's Application Default Credentials, `legacy_credentials/`, `credentials.db` and `access_tokens.db`). `gateway.db` is not masked; read gateway settings through the gateway tools, never by opening those files.";

export function containerAccessNote(target) {
  if (target?.backend === "host") {
    return "**Direct host access for this run:** **enabled by `/sudo`**. The engine process runs as the gateway daemon's OS user with the host filesystem, processes, HOME, installed commands, and network directly available. There is no channel-container boundary for this attempt. Only organization-admin messages are admitted to this sudo thread.";
  }
  if (!Array.isArray(target?.container?.mounts)) {
    return "**Container access:** no resolved runtime target was supplied at prompt/guide construction. Do not infer host access from the author's role; check the current runtime before claiming a path is mounted or absent.";
  }
  const homes = target.container.mounts.filter((m) => m.kind === "operator-home").map((m) => m.target);
  const setting = target.settings?.fullAccessHome === true ? "on" : "off";
  const access = homes.length
    ? `This channel's resolved runtime includes the operator-home mount at ${homes.map((home) => JSON.stringify(home)).join(", ")}. This is an admin-author runtime. Non-admin authors run in a separate project-only container with their normal Worker tools; they cannot see this mounted home or this container's engine state.`
    : "This channel's resolved runtime has no operator-home mount. The working folder, clean workspace and artifacts remain its host directory mounts; non-admin authors keep their normal channel tool permissions and cannot see the operator home.";
  const masks = homes.length ? target.container.mounts.filter((m) => m.kind === "mask" && m.target) : [];
  const maskNote = masks.length ? ` Masked in this run's mount: ${masks.flatMap((m) => m.hides?.length ? m.hides : [m.target]).map((p) => JSON.stringify(p)).join(", ")}.` : "";
  const extras = extraFolderDirectories(target);
  const extraNote = extras.length
    ? ` Additional folders an admin declared for this channel are mounted at their identical host paths: ${describeExtraFolders(extras)}. A read-only one refuses writes at the kernel. Nothing else outside the folders named here is mounted.`
    : "";
  return `**Container access for this run:** gateway setting \`containerFullAccessHome\` is **${setting}**. ${access}${extraNote} The operator-home mount is available ONLY to a trusted admin author's run in an Admin/Full-access channel while that gateway switch is on; with the switch off, Admin adds no home mount. When granted, that mount is the daemon user's WHOLE home, read-write: other conversations' work folders, repositories, the gateway runtime root and database, logs and metadata. ${OPERATOR_HOME_MASK_SUMMARY}${maskNote} The container remains the filesystem/process boundary. \`$HOME\` and \`~\` still refer to the channel's own home volume, not the operator's home. See the \`gateway-usage\` skill's \`references/administration.md\` for the boundary and the optional grant.`;
}

// The container's process budget, and what the daemon just did about it. A container's limit counts
// processes AND threads, is shared by every thread and job in the channel, and is held by anything
// a turn leaves running — which is how four forgotten browser sessions left an engine unable to
// start a thread (2026-11-18). The engine cannot see the limit from inside until it is hit, so
// every attempt is told the number and the two habits that keep it from mattering. Nothing here
// for a host run, an unresolved target, or a container whose runtime applies no cap.
export function processLimitNote(target) {
  if (target?.backend === "host" || !target?.container) return "";
  const c = target.container;
  const lines = [];
  const limit = Number(c.appliedLimits?.pidsLimit) || 0;
  if (limit > 0) {
    lines.push(`Process limit for this container: **${limit.toLocaleString("en-US")}** processes and threads in total, shared by every thread and job in this channel. A headless browser session takes roughly 250, and anything a turn leaves running (browser sessions, dev servers, watchers) keeps its slots after that turn ends. Close each browser session when its work is finished (\`agent-browser --session <name> close\`), stop servers you started, and keep parallel browser sessions to a few. At the limit nothing can start — commands fail with "Resource temporarily unavailable" (EAGAIN) and the engine itself can crash.`);
  }
  if (c.processReclaim) {
    lines.push(`The gateway restarted this container just before this attempt because it had run out of process slots (${describePidsUse(c.processReclaim)} in use): every process earlier turns left running in it is gone, including browser sessions, dev servers and shells. Files are untouched. Start again only what this task still needs, one at a time rather than the same load at once.`);
  } else if (c.processPressure) {
    lines.push(`This container is nearly out of process slots right now (${describePidsUse(c.processPressure)} in use)${c.processPressure.others > 0 ? " while other work is running in it" : ""}, and the gateway could not clear it. Start as few processes as possible and close what you no longer need first.`);
  }
  return lines.length ? `${lines.join(" ")}\n` : "";
}

// The launcher supplies its resolved decision. Channel mode, writable tools and mounted home
// cannot establish the current author's bypass, and a caller that omits it must stay unknown.
export function permissionBypassNote(dangerouslySkip) {
  const state = typeof dangerouslySkip === "boolean" ? (dangerouslySkip ? "enabled" : "disabled") : "unknown";
  return `Admin permission bypass for THIS attempt: **${state}**. `
    + (state === "unknown"
      ? "The resolved launch decision was not supplied; do not infer it from the channel's Admin mode. "
      : "This is the gateway's resolved admin-only bypass decision for this launch; use it when asked whether permission bypass is active. ")
    + "Worker file writes, a writable container, Codex danger-full-access and approval_policy=never do not establish gateway admin bypass. "
    + "Permission bypass and filesystem mount reach are separate facts.\n";
}

export function runtimeAccessPreamble(target, { clean, allowNetwork, dangerouslySkip, mode, autoMode, shellReads, heldReadOnly } = {}) {
  return "[Gateway container access for THIS attempt]\n"
    + "These current access facts supersede earlier turns and generic claims about host isolation. "
    + "Answer access questions from this resolved runtime, even when the conversation previously said otherwise.\n"
    + permissionBypassNote(dangerouslySkip)
    + containerAccessNote(target) + "\n"
    + processLimitNote(target)
    + gatewayStoreAccessNote(target) + "\n"
    + agentSshAccessNote(target) + "\n"
    + "Respect the user's requested scope when checking access. For requests limited to existence, metadata or permission checks, use resolved mount facts and non-mutating metadata checks only. Do not read file contents or create, modify, or delete probe files, even temporarily. If metadata cannot establish write access, report it as unverified; do not upgrade an access-check request into a write test.\n"
    + postureSwitchesNote(mode, autoMode, { shellReads: shellReads === true, heldReadOnly: heldReadOnly === true }) + "\n"
    + cleanModeNote(clean) + "\n"
    + networkPolicyNote(allowNetwork, { host: target?.backend === "host", enforced: networkEnforcedFor(target), rawNetwork: target?.container?.egress?.rawNetwork === true }) + "\n"
    + "Environment secrets, when injected into a run, are usable by its process and CLI. Write-only means masked listing/reveal surfaces and redacted outputs; it does not mean the process cannot read its environment. Do not print secret values.\n"
    + "[End gateway container access]\n\n";
}

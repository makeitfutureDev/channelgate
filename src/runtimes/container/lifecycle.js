// The container state machine: create, reuse, restart, recreate, destroy — plus the boot
// reconcile. Each channel has separate project/admin containers, with a mutex per name. Two turns
// in the same channel (a foreground reply and a scheduled run) race here by design.
//
// Reuse is decided by a FINGERPRINT of the create-time-immutable configuration (§7), carried in
// the `cg.fingerprint` label. Everything per-exec — env, channel secrets, prompt, mode, model — is
// deliberately NOT in it: rotating a channel secret retires the warm engine process through the
// pool's own fingerprint, and must not tear down a container that background jobs are using.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireKeyedLock } from "../../util/keyed-lock.js";
import { containerLabels, containerName, installFilterArgs, isOurContainer, labelArgs, LABEL_CHANNEL, LABEL_FINGERPRINT, LABEL_IMAGE, LABEL_INSTALL, LABEL_MOUNTS, LABEL_PLATFORM, runtimeArtifactDir, runtimeArtifactRoots } from "./names.js";
import { buildHistorySeedArgs, buildLaneArchiveArgs, historyMounts, historySeedMarker } from "./history.js";
import { CODEX_CONTAINER_AUTH_FILE, containerEnvDefaults, settleCredentialModes } from "./credentials.js";
import { CONTAINER_AGENT_SSH_DIR, CONTAINER_EGRESS_CA, CONTAINER_EGRESS_DIR, CONTAINER_SOCKET_DIR } from "./image-paths.js";
import { ensureEgressFor, releaseEgressFor } from "./egress-hook.js";
import { sweepStaleRunCredentialFiles } from "./stale-run-files.js";
import { removeLeftoverAgyRunHomes } from "../../gateway/agy-run-home.ts";
import { extraFolderMounts } from "../../gateway/extra-folders.js";
import { agentSshDir, ensureAgentSshIdentity } from "../../config/agent-ssh.js";
import { describePidsUse, pidsPressure, readPidsCounters } from "./pids-pressure.js";
import { ensureOperatorLoginDirs, maskBreaches, operatorHomeCredentialMasks } from "./operator-home-masks.ts";

// Hardening flags adopted near-verbatim from the Hermes review (plan §10). They are part of the
// fingerprint, so changing any of them recreates every container on the next run.
//
// `/run` is the ONLY tmpfs left. It holds the run helpers' pid files and the read-only socket
// mount, both of which must be empty at every start, and it is the one place that must not be
// executable. `/tmp` and `/var/tmp` used to be tmpfs too — and that made the idle reaper's
// ten-minute `stop` DELETE whatever an agent had parked there, a regression against the host
// backend where /tmp survives between turns (Claude Code keeps its per-session scratchpad under
// /tmp/claude-<uid>/…). They are persistent named volumes now; see PERSISTENT_TMP_DIRS.
export const TMPFS_SPECS = Object.freeze(["/run:rw,noexec,size=64m"]);

// The two temp trees a channel keeps ACROSS stops, starts and recreates: per-channel NAMED VOLUMES
// (names.js tmpVolumeNames), like the HOME volume, created with the image's own /tmp and /var/tmp
// modes (1777) on first use and removed with it when the channel is deleted.
//
// They used to be host directories under the artifact dir (`<artifactDir>/tmp`, `/var-tmp`) — and
// the artifact dir is ALSO mounted at its identical path, so the same files were visible inside
// the container at two paths. Codex's sandbox refuses exactly that: it keeps its app-server socket
// under a fixed `/tmp/codex-daemon-<uid>` and will not build a bubblewrap command while that
// directory's mount is an alias of another ("unsupported host mount … remove the bind-mount alias
// or nested mount"), so Read-mode Codex could not run a single command (live, 2026-09-27). A host
// directory anywhere under the operator's home would alias the same way in a whole-home channel;
// a volume does not, because the container engine's storage is masked out of that mount
// (OPERATOR_HOME_MASKS). The trade: an operator inspects /tmp through the CLI (`podman volume
// inspect`), not as a plain folder. `<artifactDir>/tmp` remains a plain artifact subdirectory — the
// isolated Codex run's per-run scratch (src/engines/codex.js) — just no longer aliased to /tmp.
export const PERSISTENT_TMP_DIRS = Object.freeze([
  Object.freeze({ kind: "tmp", target: "/tmp" }),
  Object.freeze({ kind: "var-tmp", target: "/var/tmp" }),
]);
export const CAP_DROP = Object.freeze(["ALL"]);
export const CAP_ADD = Object.freeze(["DAC_OVERRIDE", "CHOWN", "FOWNER"]);
export const SECURITY_OPTS = Object.freeze(["no-new-privileges"]);
export const CONTAINER_COMMAND = Object.freeze(["cg-init", "sleep", "infinity"]);
export const SOCKET_MOUNT_TARGET = CONTAINER_SOCKET_DIR;

// Full-access channels (adminMode) can be given the gateway user's WHOLE home directory
// (Settings → Container runtime → "Admin channels can access the host home"): every agent's work
// folder and memory, every repo, the gateway root with its database, logs and metadata —
// read-write, at the identical path. That is the operator's explicit choice to trust those
// channels with what the daemon account can reach. Two things are masked out of it. The container
// engine's own storage (below, relative to the home directory): a write into the overlay layers of
// a running container corrupts it, and nothing an agent needs lives there. And the gateway's OWN
// credential stores — its config directory, engine homes and license sign-ins, update snapshots,
// backup key, bootstrap env files and the operator's Claude/Codex login files — resolved from the
// live configuration in operator-home-masks.ts.
export const OPERATOR_HOME_MASKS = Object.freeze([path.join(".local", "share", "containers")]);
// The tmpfs options a mask is created with (see mountArgs for why `notmpcopyup`).
export const MASK_TMPFS_OPTIONS = "rw,noexec,nosuid,size=1m,notmpcopyup";

const GONE_PATTERN = /no such container|no container with name|is not running|only create exec sessions on running containers|container state improper|removing container/i;
// A stopped rootless Podman container can outlive its systemd scope's teardown. Retry only
// that exact conflict, without deleting the container, changing cgroups or touching volumes.
const START_SCOPE_CONFLICT = /unable to start unit "(libpod-[a-f0-9]{64}\.scope)"[\s\S]*Unit \1 was already loaded or has a fragment file\./i;
const START_SCOPE_RETRY_MS = [1_000, 2_000];

export function isContainerGoneError(text) {
  return GONE_PATTERN.test(String(text || ""));
}

// Both CLIs lay named volumes out as <volume root>/<name>/_data (verified on podman 5.7 rootless
// and matching docker's <DockerRootDir>/volumes layout). Empty until the CLI has been probed.
export function volumeHostPath(caps, volumeName) {
  if (!caps?.volumeRoot || !volumeName) return "";
  return `${caps.volumeRoot}/${volumeName}/_data`;
}

function statusOf(raw) {
  const status = String(raw || "").trim().toLowerCase();
  // podman reports "configured" for a container that has never started; docker reports "created".
  if (status === "configured") return "created";
  return status;
}

// podman prints a Go time.Time ("2026-09-02 01:51:32.139 +0300 EEST"), docker prints RFC3339.
// Neither is worth a dependency: try as-is, then a normalized form, else keep the raw string.
export function parseStartedAt(raw) {
  const text = String(raw || "").trim();
  if (!text || text.startsWith("0001-01-01")) return "";
  const direct = Date.parse(text);
  if (Number.isFinite(direct)) return new Date(direct).toISOString();
  const normalized = text.replace(/\.(\d{3})\d+/, ".$1").replace(/\s+[A-Z]{2,5}$/, "").replace(" ", "T").replace(/\s+/, "");
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : text;
}

const INSPECT_FIELDS = [
  "{{.Name}}", "{{.State.Status}}", "{{.State.StartedAt}}", "{{.Image}}",
  `{{index .Config.Labels "${LABEL_FINGERPRINT}"}}`,
  `{{index .Config.Labels "${LABEL_INSTALL}"}}`,
  `{{index .Config.Labels "${LABEL_IMAGE}"}}`,
  `{{index .Config.Labels "${LABEL_CHANNEL}"}}`,
  `{{index .Config.Labels "${LABEL_PLATFORM}"}}`,
  `{{index .Config.Labels "${LABEL_MOUNTS}"}}`,
  // The container's init as a HOST pid (0 when it is not running): the handle for reading its
  // process-limit counters from outside (pids-pressure.js). Both podman and docker report it.
  "{{.State.Pid}}",
];
export const INSPECT_FORMAT = INSPECT_FIELDS.join("|");

function field(value) {
  const text = String(value ?? "").trim();
  return text === "<no value>" ? "" : text;
}

// Tolerant of a 9-field line on purpose: `cg.mounts` was added after containers were already in
// service, and a container created before it reports nothing for that field. An empty mount
// fingerprint means "unknown", which ensureUp treats as mount-affecting rather than benign.
export function parseInspectLine(line) {
  const parts = String(line || "").split("|");
  if (parts.length < 9) return null;
  return {
    exists: true,
    name: field(parts[0]).replace(/^\//, ""),
    status: statusOf(parts[1]),
    startedAt: parseStartedAt(parts[2]),
    imageId: field(parts[3]),
    fingerprint: field(parts[4]),
    mountFingerprint: field(parts[9]),
    pid: /^\d+$/.test(field(parts[10])) ? Number(field(parts[10])) : 0,
    labels: {
      [LABEL_INSTALL]: field(parts[5]),
      [LABEL_IMAGE]: field(parts[6]),
      [LABEL_CHANNEL]: field(parts[7]),
      [LABEL_PLATFORM]: field(parts[8]),
      [LABEL_FINGERPRINT]: field(parts[4]),
      [LABEL_MOUNTS]: field(parts[9]),
    },
  };
}

// ── Mounts ────────────────────────────────────────────────────────────────────────────────────
// Identical absolute paths on both sides are LOAD-BEARING: session transcripts, /resume, git
// worktrees and every absolute path the model prints have to stay valid in the daemon too.
//
// What is never mounted: the gateway root, the whole config/, gateway.db, the per-channel metadata folder,
// the daemon checkout, and the operator's ~/.claude or ~/.codex directories. Sources under the
// gateway root include the clean workspace (for clean mode), the read-only MCP socket directory
// and the dedicated shared SSH identity below. The Codex auth FILE is a legacy credential
// mount, and only outside the egress proxy (legacy bridge mode, or an API-key login): it is the
// resolved real file — see credentials.js for why it is a file and not a dir. Behind the proxy
// Codex is relayed. The deliberately shared outbound SSH keypair is a separate read-only
// config/agent-ssh subdirectory mounted at ~/.ssh/channelgate in every channel and runtime scope.
// It is readable/copyable by container shell users; it conveys no egress or destination grant.
// A wider exception is the operator-home grant (operatorHomeMounts below): a
// Full-access channel, while the gateway-wide switch is on, gets the daemon user's whole home.
//
// `/tmp` and `/var/tmp` are mounts rather than tmpfs so a stop cannot empty them
// (PERSISTENT_TMP_DIRS). Together with the HOME volume that means NOTHING a channel accumulates —
// logins, installed CLIs, caches, scratch files — is lost to a stop, a restart or a recreate.
// Container processes can replace children of a mounted artifact tree. A symlink there must
// never be resolved by Podman as a new host mount. Reject every symlink component, including
// ancestors, and fail closed instead of logging and letting the CLI create/follow it itself.
export function assertSafeBindSource(source) {
  const absolute = path.resolve(source);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const entry = lstatSync(current);
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`Unsafe container bind source: ${current} must be a real directory`);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
  }
}

// Codex's app-server keeps its socket in a FIXED directory, `/tmp/codex-daemon-<uid>`, and its
// bubblewrap sandbox refuses to build a command unless that directory (a) is not an alias of
// another mount — no host path inside the container is visible at two paths — and (b) is owned by
// the user with mode 0700 ("app-server socket directory has an unsupported host mount … remove the
// bind-mount alias or nested mount", "must be a user-owned directory with mode 0700"). The /tmp
// volume alone satisfies (a) in an ordinary channel, but not in a whole-home Admin channel: the
// volume's storage, and the container's own root filesystem, live under the operator's home, which
// that container ALSO mounts. A small tmpfs on the socket directory itself is its own mount with no
// host source at all, so Read-mode (and home-guarded) Codex runs everywhere (live, 2026-09-27). It
// is emptied on every start, which is fine for a socket. Ownership: rootless podman's `U` chowns it
// to the keep-id user; docker takes the kernel's uid=/gid= options (chosen per CLI in mountArgs).
export const CODEX_SOCKET_DIR_PREFIX = "/tmp/codex-daemon-";
export function codexSocketMount(base) {
  const c = base?.container || {};
  if (c.uid == null) return [];
  return [{ kind: "codex-socket", type: "tmpfs", source: "", target: `${CODEX_SOCKET_DIR_PREFIX}${c.uid}`, mode: "rw", options: "rw,nosuid,nodev,noexec,size=1m,mode=0700", owner: { uid: c.uid, gid: c.gid ?? c.uid } }];
}

// The ownership half of a user-owned tmpfs, for the CLI that will create it.
function tmpfsOwnerOption(owner, caps) {
  if (!owner) return "";
  return caps?.uidStrategy === "keep-id" ? "U" : `uid=${owner.uid},gid=${owner.gid}`;
}

export function buildMounts(base) {
  const mounts = [
    { kind: "workdir", type: "bind", source: base.workDir, target: base.workDir, mode: "rw" },
    { kind: "clean", type: "bind", source: base.cleanWorkDir, target: base.cleanWorkDir, mode: "rw" },
    { kind: "artifacts", type: "bind", source: base.artifactDir, target: base.artifactDir, mode: "rw" },
    // Admin-declared additional folders at their identical host paths (src/gateway/extra-folders.js);
    // the resolver already proved each one exists, is a real directory and overlaps nothing else.
    ...extraFolderMounts(base),
    // Persistent /tmp and /var/tmp. Nothing an agent leaves in them is lost to a stop or a
    // recreate, which is the difference between a container channel and the host backend.
    ...PERSISTENT_TMP_DIRS.map(({ kind, target }) => ({
      kind,
      type: "volume",
      source: base.container?.tmpVolumes?.[kind] || "",
      target,
      mode: "rw",
    })),
    // After /tmp: destinations are applied deepest-last, so this lands on top of the /tmp volume.
    ...codexSocketMount(base),
    { kind: "home", type: "volume", source: base.container?.homeVolume || "", target: "/home/agent", mode: "rw" },
    { kind: "agent-ssh", type: "bind", source: agentSshDir(), target: CONTAINER_AGENT_SSH_DIR, mode: "ro" },
    ...(base.container?.sharedHistory === true ? historyMounts(base) : []),
    { kind: "socket", type: "bind", source: base.socketDir, target: SOCKET_MOUNT_TARGET, mode: "ro" },
    { kind: "codex-auth", type: "bind-file", source: base.codexAuthFile || "", target: CODEX_CONTAINER_AUTH_FILE, mode: "rw", resolved: false },
    ...egressMounts(base),
    ...operatorHomeMounts(base),
  ];
  return mounts.filter((mount) => mount.type === "tmpfs" || mount.source);
}

// The egress proxy's two mounts, present only while the proxy is this target's egress
// (egress-hook.js): the channel's OWN socket directory — the daemon's per-channel listener, whose
// PATH is the channel identity, so it is never under the shared control-socket dir — and the CA
// trust bundle (the host's system roots + the deployment's egress CA) that every CA variable in
// egress-env.js names. Both read-only. The bundle is a FILE: `bind-file` renders like any bind, and
// ensureBindSources below never mkdirs a file source (the service writes it at boot, in place, so
// a running container's mount keeps pointing at the current bytes).
export function egressMounts(base) {
  const plan = base?.container?.egress;
  if (!plan?.active) return [];
  return [
    { kind: "egress", type: "bind", source: plan.socketDir, target: CONTAINER_EGRESS_DIR, mode: "ro" },
    { kind: "egress-ca", type: "bind-file", source: plan.caBundle, target: CONTAINER_EGRESS_CA, mode: "ro" },
  ];
}

// The operator home is granted only in the trusted admin runtime scope, Admin channel mode,
// and with the gateway-wide switch on. A member target is a separate project-only container,
// with separate state and artifacts, so its Worker tools never reach an admin's home mount.
export function operatorHomeGranted(base) {
  return base?.runtimeScope === "admin" && Boolean(base?.meta?.adminMode) && base?.settings?.fullAccessHome === true;
}

export function operatorHomeDir() {
  return os.homedir();
}

export function operatorHomeMounts(base) {
  if (!operatorHomeGranted(base)) return [];
  const home = operatorHomeDir();
  // A login directory must exist to be masked: create a missing one first, so a first sign-in on
  // the host never appears inside a running container (operator-home-masks.ts).
  ensureOperatorLoginDirs(home);
  return [
    { kind: "operator-home", type: "bind", source: home, target: home, mode: "rw" },
    // Masks apply deepest-last, so they sit on top of the home bind inside the container — and on
    // top of a work folder or additional folder bind that contains one (always shallower).
    ...OPERATOR_HOME_MASKS.map((rel) => ({ kind: "mask", type: "tmpfs", source: "", target: path.join(home, rel), mode: "rw", reason: "the container engine's storage" })),
    ...operatorHomeCredentialMasks(home, { alsoMasked: OPERATOR_HOME_MASKS.map((rel) => path.join(home, rel)) }),
  ];
}

// A `start` refused because a bind source in the create-time spec is gone (podman: "statfs <path>:
// no such file or directory"; docker with --mount: "bind source path does not exist").
const MISSING_SOURCE_START_ERROR = /no such file or directory|bind source path does not exist/i;

function mountArgs(mounts, caps) {
  const args = [];
  for (const mount of mounts) {
    // Destinations are applied deepest-last by both CLIs, so the Codex auth file lands inside the
    // HOME volume correctly (verified on podman 5.7 rootless) — and a tmpfs mask lands on top of
    // the operator-home bind it hides a subtree of.
    if (mount.type === "tmpfs") {
      // `notmpcopyup` is load-bearing: podman's --tmpfs default copies the destination's existing
      // contents INTO the tmpfs, and the destination here is the multi-gigabyte container store —
      // the create fails with "no space left on device" before the mask is ever applied (proven
      // live on podman 5.7). The mask must be empty; nothing is copied.
      const options = mount.options
        ? [mount.options, tmpfsOwnerOption(mount.owner, caps), "notmpcopyup"].filter(Boolean).join(",")
        : MASK_TMPFS_OPTIONS;
      args.push("--tmpfs", `${mount.target}:${options}`);
      continue;
    }
    args.push("-v", `${mount.source}:${mount.target}${mount.mode === "ro" ? ":ro" : ""}`);
  }
  return args;
}

// ── Fingerprint ───────────────────────────────────────────────────────────────────────────────
// The create-time inputs that decide WHAT THE CONTAINER CAN SEE, hashed on their own.
//
// A stale full fingerprint is not one thing. "The image was rebuilt" is a container that still sees
// exactly the right directories — it can finish the jobs inside it and be replaced when it next
// goes idle. "The workspace moved" is a container bound to paths that may not exist any more: a
// channel whose `workDir` was pointed at a subfolder and then back again kept a warm container
// whose workspace bind still named the (by then deleted) subfolder, and three turns exec'd into it
// died on `Append system prompt file not found: …/CLAUDE.md`. So the mount half is compared
// separately and never deferred — see ensureUp.
//
// Deliberately NOT in here: the image, cgroup limits, caps and the security opts. They change how
// the container BEHAVES, not which host directories it is looking at, and the existing deferral is
// the right answer for them. The NETWORK MODE is the one behavioural exception (egress P2): what a
// container can reach is part of what it can see, and a deferred switch would leave a bridged
// container — say, one whose `rawNetwork` was just cleared — serving turns that every surface
// reports as proxy-enforced. So a network change is never deferred either.
// The entries bound back over a login-directory mask ("mask-passthrough") are left out of both
// fingerprints: that list follows the operator's own login directories (a new top-level entry, a
// host session opening or closing), and a change in it is a stale view, never a leak — the mask
// itself is in the fingerprint. Without this, every host Codex or Claude session rebuilt every
// admin home container.
function fingerprintMounts(mounts) {
  return (mounts || []).filter((m) => m?.kind !== "mask-passthrough").map((m) => `${m.kind}:${m.type}:${m.source}:${m.target}:${m.mode}`).sort();
}

export function containerMountFingerprint(target) {
  const c = target?.container || {};
  const canonical = JSON.stringify({
    v: 1,
    workDir: target?.workDir || "",
    cleanWorkDir: target?.cleanWorkDir || "",
    artifactDir: target?.artifactDir || "",
    homeVolume: c.homeVolume || "",
    network: c.network || "",
    mounts: fingerprintMounts(c.mounts),
  });
  return `m1-${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

export function containerFingerprint(target) {
  const c = target?.container || {};
  const canonical = JSON.stringify({
    v: 1,
    imageId: c.imageId || "",
    imageRef: c.image || "",
    imageVersion: c.imageVersion || "",
    workDir: target?.workDir || "",
    cleanWorkDir: target?.cleanWorkDir || "",
    artifactDir: target?.artifactDir || "",
    homeVolume: c.homeVolume || "",
    uidStrategy: c.uidStrategy || "",
    uid: c.uid ?? null,
    gid: c.gid ?? null,
    network: c.network || "",
    tmpfs: [...TMPFS_SPECS],
    capDrop: [...CAP_DROP],
    capAdd: [...CAP_ADD],
    securityOpts: [...SECURITY_OPTS],
    limits: c.appliedLimits || null,
    credentialMode: c.credentialMode || {},
    mounts: fingerprintMounts(c.mounts),
    packages: [], // reserved: the declared-packages list (P3)
  });
  return `c1-${createHash("sha256").update(canonical).digest("hex").slice(0, 32)}`;
}

// ── Create argv ───────────────────────────────────────────────────────────────────────────────
export function buildCreateArgs(target, caps, { fingerprint = "", mountFingerprint = containerMountFingerprint(target), created = new Date().toISOString() } = {}) {
  const c = target.container;
  const args = ["run", "-d", "--name", c.name];
  args.push(...labelArgs(containerLabels(target, { fingerprint, mountFingerprint, image: c.image, created })));
  if (caps.uidStrategy === "keep-id") args.push("--userns=keep-id");
  else if (c.uid != null && c.gid != null) args.push("--user", `${c.uid}:${c.gid}`);
  if (caps.supportsInit) args.push("--init");
  args.push(...mountArgs(c.mounts, caps));
  for (const spec of TMPFS_SPECS) args.push("--tmpfs", spec);
  for (const cap of CAP_DROP) args.push("--cap-drop", cap);
  for (const cap of CAP_ADD) args.push("--cap-add", cap);
  for (const opt of SECURITY_OPTS) args.push("--security-opt", opt);
  const limits = c.appliedLimits;
  if (limits?.pidsLimit) args.push("--pids-limit", String(limits.pidsLimit));
  if (limits?.memory) args.push("--memory", limits.memory);
  if (limits?.cpus) args.push("--cpus", limits.cpus);
  args.push("--network", c.network);
  args.push("-w", target.workDir);
  const env = { ...containerEnvDefaults(target), CG_ARTIFACT_DIR: target.artifactDir || "" };
  for (const [key, value] of Object.entries(env)) {
    if (value === "" || value == null) continue;
    args.push("-e", `${key}=${value}`);
  }
  args.push(c.image, ...CONTAINER_COMMAND);
  return args;
}

// ── The lifecycle object ──────────────────────────────────────────────────────────────────────
// How long a turn will wait for the runs already inside a container to finish when the container
// has to be REBUILT before it can be used (its mounts changed). Repeat the notice while waiting;
// readiness is cancellable and has no deadline that discards an accepted turn.
export const DEFAULT_RECREATE_WAIT_MS = 60_000; // repeat notice interval; never a run deadline
export const DEFAULT_RECREATE_POLL_MS = 1_000;

// Whether a host process still exists. EPERM means it exists under another user.
export function hostPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export function createContainerLifecycle({
  cli, image, reaper, log = () => {}, now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
  recreateWaitMs = DEFAULT_RECREATE_WAIT_MS,
  recreatePollMs = DEFAULT_RECREATE_POLL_MS,
  readPids = readPidsCounters,
  pidAlive = hostPidAlive,
  probeMasks = maskBreaches,
} = {}) {
  const preparing = new Map(); // container → leases waiting for readiness, not running inside
  const unverifiedMasks = new Set(); // containers whose masks could not be checked (logged once)

  // The process-limit counters of a RUNNING container, read from the host. Unknown (null) on any
  // failure — an unreadable cgroup must never fail a run or look like pressure.
  async function pidsCountersFor(info) {
    if (!info?.exists || info.status !== "running" || !(info.pid > 1)) return null;
    try { return await readPids({ pid: info.pid }); } catch { return null; }
  }

  const checkAbort = (signal) => {
    if (signal?.aborted) throw Object.assign(new Error("Run aborted while waiting for its channel container"), { name: "AbortError", details: { explicitStop: true } });
  };
  async function waitPoll(signal, delayMs = recreatePollMs) {
    checkAbort(signal);
    let onAbort;
    try {
      await Promise.race([sleep(delayMs), ...(signal ? [new Promise((_, reject) => {
        onAbort = () => { try { checkAbort(signal); } catch (error) { reject(error); } };
        signal.addEventListener("abort", onAbort, { once: true });
      })] : [])]);
      checkAbort(signal);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async function inspectByRef(caps, ref) {
    const result = await cli.runWith(caps, ["inspect", "--type", "container", "--format", INSPECT_FORMAT, ref], { timeoutMs: 30_000 });
    if (result.code !== 0) {
      if (isContainerGoneError(result.stderr)) return { exists: false, status: "missing" };
      throw new Error(`could not inspect container ${ref}: ${String(result.stderr || "").trim() || `exit ${result.code}`}`);
    }
    const line = String(result.stdout || "").trim().split("\n").filter(Boolean)[0];
    const parsed = line ? parseInspectLine(line) : null;
    return parsed || { exists: false, status: "missing" };
  }

  // Every container this INSTALL owns, running or not. Discovery is by label, never by a stored id.
  async function listOurContainers(caps) {
    const listed = await cli.runWith(caps, ["ps", "-a", ...installFilterArgs(), "-q"], { timeoutMs: 30_000 });
    if (listed.code !== 0) throw new Error(`could not list containers: ${String(listed.stderr || "").trim()}`);
    const ids = String(listed.stdout || "").trim().split("\n").map((s) => s.trim()).filter(Boolean);
    if (!ids.length) return [];
    const inspected = await cli.runWith(caps, ["inspect", "--type", "container", "--format", INSPECT_FORMAT, ...ids], { timeoutMs: 60_000 });
    return String(inspected.stdout || "")
      .split("\n")
      .map((line) => parseInspectLine(line.trim()))
      .filter((entry) => entry && isOurContainer(entry.labels));
  }

  // Settle the parts of the target that need I/O to know: the resolved image, whether cgroup
  // limits are actually usable, the real credential modes and the credential mount. Called inside
  // ensureUp's mutex, BEFORE the fingerprint is computed, so what we compare is what we created.
  function settleTarget(target, { caps, img, env = process.env }) {
    const c = target.container;
    // Publish a complete keypair before any CLI can auto-create its bind source. Validation on
    // reuse fails closed on a damaged identity rather than handing out a replacement key.
    ensureAgentSshIdentity();
    c.imageId = img.id;
    c.imageVersion = img.version;
    c.cgroupLimits = caps.cgroupLimits;
    c.uidStrategy = caps.uidStrategy;
    // Host-side path of the HOME volume's data dir. With keep-id the files inside are owned by the
    // daemon user, so host-side accounting (Codex rollout/token reading) can read them directly.
    c.homeVolumeHostPath = volumeHostPath(caps, c.homeVolume);
    c.appliedLimits = caps.cgroupLimits
      ? { pidsLimit: c.limits.pidsLimit, memory: c.limits.memory, cpus: c.limits.cpus }
      : null;
    if (!caps.cgroupLimits && (c.limits.memory || c.limits.cpus || c.limits.pidsLimit)) {
      log(`[container] ${/not delegated/.test(caps.reason || "") ? "cgroup limits are not delegated" : "resource limits are not verified"} — ${c.name} runs without pids/memory/cpu caps`);
    }
    const settled = settleCredentialModes(target.settings, env, { egressActive: c.egress?.active === true, meta: target.meta });
    c.credentialMode = settled.modes;
    // "" in relay mode: the real Codex login is never a mount behind the egress proxy.
    c.codexAuthFile = settled.codexAuthFile;
    // Rebuild rather than patch: ensureUp can run more than once on one target (the out-of-band
    // retry), and a credential that appeared since the last pass has to come BACK as a mount.
    target.codexAuthFile = settled.codexAuthFile;
    c.mounts = buildMounts(target).map((mount) => (mount.kind === "codex-auth" ? { ...mount, resolved: true } : mount));
    return c;
  }

  // Host-side preparation that must exist before the container is created: the artifact dir
  // (0700, bind-mounted at its identical path), the workdir and the clean workspace. Nothing
  // credential-shaped is ever staged here (see credentials.js).
  function prepareHostSide(target) {
    // static-check: allow-shared-path — the base itself, a daemon-derived path; nothing below it is touched here
    if (target.artifactDir) mkdirSync(target.artifactDir, { recursive: true, mode: 0o700 });
    sweepRunCredentials(target);
    for (const dir of [target.workDir, target.cleanWorkDir]) {
      if (dir) mkdirSync(dir, { recursive: true });
    }
    // Also before a START, not just a create: the persistent /tmp and /var/tmp sources are host
    // directories an operator can delete between two turns, and a missing bind source is a create
    // failure on one CLI and a silently root-owned auto-created directory on the other.
    ensureBindSources(target);
  }

  // Per-run credential files a crashed or interrupted run left in the artifact dir (see
  // stale-run-files.js). Before every create/start — no process from before a start survives it —
  // and at boot for the containers already running.
  function sweepRunCredentials(target) {
    const removed = sweepStaleRunCredentialFiles(target?.artifactDir, { now: now() });
    if (removed) log(`[container] swept ${removed} stale per-run credential file(s) from ${target.slug || target.container?.name || target.artifactDir}`);
    return removed;
  }

  // Every bind-mount SOURCE must exist before `run`, or the CLI fails the create with a bare
  // "statfs … no such file or directory". The daemon normally creates them all at boot or before
  // the turn (socket dir, clean workspace, artifact dir), but the backend must not depend on that
  // ordering — a host where the socket server could not bind still has a socket DIR to mount.
  function ensureBindSources(target) {
    // A passthrough entry that vanished on the host since it was listed is dropped, never
    // recreated: mkdir would invent a host path, and a missing source would fail the create.
    if (Array.isArray(target.container?.mounts)) {
      target.container.mounts = target.container.mounts.filter((mount) => mount.kind !== "mask-passthrough" || existsSync(mount.source));
    }
    for (const mount of target.container?.mounts || []) {
      if (mount.kind === "mask-passthrough") continue;
      if (mount.type !== "bind" || !mount.source) continue;
      assertSafeBindSource(mount.source);
      // Only the migration may create individual history trees. Inventing an empty
      // bind source before checking an existing store would hide a missing transcript tree.
      const dir = mount.kind.startsWith("history-") ? path.dirname(mount.source) : mount.source;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      assertSafeBindSource(mount.source);
    }
  }

  // The bind sources in a stopped container's create-time spec that no longer exist on the host.
  // An inspect that fails or answers in an unexpected shape reports nothing: the start then runs
  // as before, and a start failure on a missing path is still caught (ensureUp).
  async function missingBindSources(caps, name) {
    const result = await cli.runWith(caps, ["inspect", "--type", "container", "--format", "{{json .Mounts}}", name], { timeoutMs: 30_000 });
    if (result.code !== 0) return [];
    let mounts;
    try {
      mounts = JSON.parse(String(result.stdout || "").trim());
    } catch {
      return [];
    }
    if (!Array.isArray(mounts)) return [];
    return mounts
      .filter((mount) => String(mount?.Type || "").toLowerCase() === "bind" && typeof mount.Source === "string" && mount.Source && !existsSync(mount.Source))
      .map((mount) => mount.Source);
  }

  async function createContainer(caps, target, fingerprint, mountFingerprint) {
    ensureBindSources(target);
    if (target.container.sharedHistory) {
      const prepared = await cli.runWith(caps, buildLaneArchiveArgs(target, caps), { timeoutMs: 120_000 });
      if (prepared.code !== 0) throw new Error("Could not prepare the private HOME archive link. Inspect this lane’s .codex/archived_sessions before retrying.");
    }
    const args = buildCreateArgs(target, caps, { fingerprint, mountFingerprint });
    const result = await cli.runWith(caps, args, { timeoutMs: 120_000 });
    if (result.code === 0) return;
    const stderr = String(result.stderr || "").trim();
    // A concurrent creator (the other gateway process, or a retry after a lost answer) can win the
    // name; adopt whatever is there rather than failing the turn.
    if (/already in use|already exists/i.test(stderr)) {
      log(`[container] ${target.container.name} already exists — adopting it`);
      return;
    }
    throw new Error(`could not create container ${target.container.name}: ${stderr || `exit ${result.code}`}`);
  }

  // The old project HOME is the only automatically publishable legacy source. An admin HOME
  // may contain host-carried /sudo sessions and remains intact for an explicit reviewed import.
  // Drain both lanes before relocating their shared archive. Old binds pin the same inode.
  async function prepareSharedHistory(caps, target, { signal, announce }) {
    if (!target.container?.sharedHistory) return;
    const marker = historySeedMarker(target);
    const releaseHistory = await acquireKeyedLock("cg-channel-history", target.container.historyRoot, { signal });
    try {
      const ready = lstatSync(marker, { throwIfNoEntry: false });
      if (ready) {
        const root = path.dirname(marker);
        const archive = lstatSync(path.join(root, "codex-sessions/.cg-archive"), { throwIfNoEntry: false });
        const projects = lstatSync(path.join(root, "claude-projects"), { throwIfNoEntry: false });
        if (!ready.isDirectory() || !archive?.isDirectory() || !projects?.isDirectory() || lstatSync(path.join(root, "codex-archived-sessions"), { throwIfNoEntry: false })) {
          throw new Error("Shared archive layout changed. Inspect the channel history store before retrying.");
        }
        return;
      }
      const lanes = ["project", "admin"].map(runtimeScope => containerName({ ...target, runtimeScope }));
      const occupants = () => {
        return lanes.reduce((count, name) => {
          const excluded = new Set(Array.from(preparing.get(name) || [], waiter => waiter.leaseId));
          return count + reaper.leaseCount(name, { exclude: [...excluded] });
        }, 0);
      };
      while (occupants() > 0) {
        announceOnce(announce, "Preparing shared channel history — waiting for existing channel sessions to finish. Stop cancels this wait.");
        await waitPoll(signal);
      }
      checkAbort(signal);
      const result = await cli.runWith(caps, buildHistorySeedArgs(target, caps), { timeoutMs: 120_000 });
      checkAbort(signal);
      if (result.code !== 0) throw new Error("Could not prepare shared channel history. Inspect the transcript migration before retrying.");
      log(`[container] prepared shared conversation history for ${target.slug}`);
    } finally {
      releaseHistory();
    }
  }

  async function startContainer(caps, name, { signal } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      checkAbort(signal);
      const result = await cli.runWith(caps, ["start", name], { timeoutMs: 60_000 });
      if (result.code === 0) return;
      checkAbort(signal);
      const stderr = String(result.stderr || "").trim();
      if (caps.kind !== "podman" || !caps.rootless || !START_SCOPE_CONFLICT.test(stderr) || attempt >= START_SCOPE_RETRY_MS.length) {
        throw new Error(`could not start container ${name}: ${stderr || `exit ${result.code}`}`);
      }
      log(`[container] ${name} previous systemd scope is still loaded — retrying start (${attempt + 1}/${START_SCOPE_RETRY_MS.length})`);
      await waitPoll(signal, START_SCOPE_RETRY_MS[attempt]);
    }
  }

  async function stopContainer(name, { caps = null, settings = null, reason = "" } = {}) {
    const resolved = caps || (await cli.probe(settings || {}, { image: settings?.image }));
    const result = await cli.runWith(resolved, ["stop", "-t", "10", name], { timeoutMs: 120_000 });
    if (result.code !== 0 && !isContainerGoneError(result.stderr)) {
      throw new Error(`could not stop container ${name}: ${String(result.stderr || "").trim()}`);
    }
    reaper.markStopped(name);
    if (reason) log(`[container] ${name} stopped (${reason})`);
  }

  async function removeContainer(caps, name, { volumes = "", strictVolumes = false, preserveLeases = false } = {}) {
    const result = await cli.runWith(caps, ["rm", "-f", name], { timeoutMs: 120_000 });
    if (result.code !== 0 && !isContainerGoneError(result.stderr)) {
      throw new Error(`could not remove container ${name}: ${String(result.stderr || "").trim()}`);
    }
    if (!preserveLeases) reaper.forget(name);
    // One `volume rm` per volume: a missing one must not keep the others from going.
    for (const volume of [volumes].flat().filter(Boolean)) {
      const removed = await cli.runWith(caps, ["volume", "rm", volume], { timeoutMs: 60_000 });
      if (removed.code !== 0 && !/no such volume|not found/i.test(String(removed.stderr || ""))) {
        if (strictVolumes) throw new Error(`could not remove smoke volume ${volume}`);
        log(`[container] could not remove volume ${volume}: ${String(removed.stderr || "").trim()}`);
      }
    }
  }

  // `lease` is the CALLER's own lease on this container, when it took one before asking (run.js and
  // the memory reviewer both do — the idle reaper must not stop an environment a turn is about to
  // spawn into). It is excluded from "is anyone else inside?", because a turn is not a reason to
  // refuse to rebuild the container that turn is waiting for.
  //
  // `reclaimProcesses`: the caller is a turn that will TELL someone when a container full of
  // leftover processes had to be restarted for it (run.js). Everything else that brings a container
  // up — the memory reviewer, an SSH session, `/resume` inspection, a carry — never restarts one on
  // its own: a silent restart would end processes the next turn was counting on, and a developer
  // who attached to look at a full container must find it as it was.
  async function ensureUp(target, { announce = null, lease = null, forceImage = false, signal = null, reclaimProcesses = false } = {}) {
    const name = target?.container?.name;
    if (!name) throw new Error("container target is missing its name");
    const ownLeaseId = typeof lease === "string" ? lease : (lease?.id || "");
    checkAbort(signal);
    const waiters = preparing.get(name) || new Set();
    if (waiters.size) announceOnce(announce, "Waiting for this channel's container preparation — Stop cancels this wait.");
    preparing.set(name, waiters);
    const waiter = { leaseId: ownLeaseId };
    waiters.add(waiter);
    const othersInside = () => reaper.leaseCount(name, { exclude: [...waiters].map((item) => item.leaseId) });
    const startedAt = now();
    let release = null;
    let slowTimer = null;
    try {
      release = await acquireKeyedLock("cg-container", name, { signal });
      checkAbort(signal);
      const caps = await cli.probe(target.settings, { image: target.settings?.image });
      if (!caps.ok) throw new Error(caps.reason);
      const img = await image.inspect(caps, target.settings, { force: forceImage });
      if (!img.present) throw new Error(img.reason);
      // The channel's egress listener first: its socket directory is a bind source, and a
      // container must never come up pointing at a proxy that is not listening. Throws (fail
      // closed, remedy named) when the service cannot bind it.
      await ensureEgressFor(target);
      settleTarget(target, { caps, img });
      ensureBindSources(target);
      await prepareSharedHistory(caps, target, { signal, announce });
      const fingerprint = containerFingerprint(target);
      const mountFingerprint = containerMountFingerprint(target);
      target.container.fingerprint = fingerprint;
      target.container.mountFingerprint = mountFingerprint;

      let info = await inspectByRef(caps, name);
      if (info.exists && !isOurContainer(info.labels)) {
        throw new Error(
          `a container named ${name} already exists but does not belong to this ChannelGate install `
          + `(cg.install=${info.labels[LABEL_INSTALL] || "none"}). Remove or rename it by hand — the gateway will not touch it.`,
        );
      }
      // Podman can report a container "running" or "stopping" whose processes are gone: on a
      // system-service install the containers share the unit's cgroup, so systemd kills them on a
      // gateway restart (even mid-stop) without Podman recording it, and every exec then fails.
      // Its host init pid is the truth; a dead one is removed and recreated (HOME volume kept).
      if (info.exists && ["running", "stopping"].includes(info.status) && info.pid > 1 && !pidAlive(info.pid)) {
        log(`[container] ${name} is listed as ${info.status} but its process ${info.pid} is gone — removing and recreating it`);
        await removeContainer(caps, name, { preserveLeases: true });
        info = { exists: false, status: "missing" };
      }
      if (info.exists && !["running", "exited", "created", "stopped"].includes(info.status)) {
        throw new Error(`container ${name} is ${info.status} — the gateway will not use it. Inspect it by hand.`);
      }

      // A mask is part of the create-time spec, but the kernel detaches a mount from a path the
      // HOST renames over — and Claude Code rewrites its login file by rename on every refresh. A
      // running container whose mask fell off now shows what the mask hid, so it is treated
      // exactly like one whose mounts changed (operator-home-masks.ts). Unknown is logged, not
      // acted on: an unreadable /proc must not rebuild a container on every turn.
      let breaches = [];
      if (info.exists && info.status === "running" && info.fingerprint === fingerprint) {
        const found = probeMasks(info.pid, target.container.mounts);
        if (found === null) {
          if (!unverifiedMasks.has(name)) log(`[container] could not verify the operator-home masks of ${name} (its root is unreadable from the host)`);
          unverifiedMasks.add(name);
        } else breaches = found;
        if (breaches.length) log(`[container] ${name} lost ${breaches.length} operator-home mask(s) to a host-side rewrite — rebuilding it`);
      }

      let recreate = false;
      if (info.exists && (info.fingerprint !== fingerprint || breaches.length)) {
        // What KIND of stale? A container whose mounts still match can keep running the jobs inside
        // it (the image is newer, nothing it can see moved). A container whose mounts do NOT match
        // is looking at the wrong host directories — possibly deleted ones — and no turn may be
        // exec'd into it. An unknown stored value (a container created before the `cg.mounts` label)
        // counts as changed: fail closed. A detached mask is a mount change too.
        const mountsChanged = breaches.length > 0 || info.mountFingerprint !== mountFingerprint;
        if (info.status !== "running" || othersInside() === 0) {
          log(`[container] ${name} configuration changed — recreating (background state in it is lost)`);
          recreate = true;
        } else if (mountsChanged) {
          // Preparatory leases keep the idle reaper away but are not processes inside.
          // Wait until actual occupants finish; a user Stop cancels without rebuilding.
          target.container.recreatePending = true;
          log(`[container] ${name} workspace mounts changed — waiting for active runs before rebuilding`);
          announceOnce(announce, breaches.length
            ? "This channel's container has to be rebuilt to hide the gateway's credential files again — waiting for the runs still inside it to finish. Stop cancels this wait."
            : "This channel's workspace changed, so its container has to be rebuilt — waiting for the runs still inside it to finish. Stop cancels this wait.");
          let nextNotice = now() + recreateWaitMs;
          while (othersInside() > 0) {
            await waitPoll(signal);
            if (othersInside() > 0 && now() >= nextNotice) {
              announceOnce(announce, `Still waiting to rebuild this channel's container — ${othersInside()} active run(s) remain. It will continue automatically when they finish; Stop cancels this wait.`);
              nextNotice = now() + recreateWaitMs;
            }
          }
          checkAbort(signal);
          log(`[container] ${name} is idle now — rebuilding it for the changed workspace mounts`);
          recreate = true;
        } else {
          // Busy, but nothing it can SEE changed (a rebuilt image, a limit, the network mode). Use
          // it for this turn and recreate at the next idle moment, as before.
          target.container.recreatePending = true;
          log(`[container] ${name} configuration changed but runs are active — recreating when it next goes idle`);
        }
      }
      checkAbort(signal);
      if (recreate) {
        await removeContainer(caps, name, { preserveLeases: true });
        info = { exists: false, status: "missing" };
        target.container.recreatePending = false;
      }

      // ── Process-limit pressure ──────────────────────────────────────────────────────────────
      // Work that ended can leave processes behind — a browser daemon that detached into its own
      // session, a dev server, the children of an engine that crashed. They count against the
      // container's process limit until it next goes idle, and a container AT the limit cannot
      // start a thread: the engine aborts within seconds, every automatic resume is exec'd into
      // the same full container and aborts the same way, and the agent cannot even run `kill`
      // (live, 2026-11-18: four orphaned browsers held 1,000 of 1,024 slots through six attempts).
      // Nothing inside can fix that, so the daemon does: when nobody else is working in the
      // container, restart it — exactly what the idle reaper would have done a few minutes later.
      // With other work inside it is left alone and the turn is told why it may fail.
      let reclaimed = null;
      let processPressure = null;
      const counters = await pidsCountersFor(info);
      const pressure = pidsPressure(counters);
      // What this turn starts from, for the post-mortem (processLimitStatus): refusals counted
      // before it began are not its own.
      target.container.pidsBaseline = counters ? { pid: info.pid, deniedTotal: counters.deniedTotal } : null;
      if (pressure.exhausted) {
        const use = describePidsUse(pressure);
        const others = othersInside();
        if (reclaimProcesses && others === 0) {
          log(`[container] ${name} is out of process slots (${use}) with no active work inside — restarting it to clear leftover processes`);
          try {
            await stopContainer(name, { caps, reason: `process limit reached (${use})` });
            info = { ...info, status: "exited", pid: 0 };
            reclaimed = { current: pressure.current, max: pressure.max };
            target.container.pidsBaseline = null;
          } catch (error) {
            // A stop that failed leaves the container as it was: the turn is attempted in it and
            // told it is full, exactly as when someone else is inside. Never a new way to fail.
            log(`[container] could not restart ${name} to clear its processes: ${error?.message || error}`);
            processPressure = { current: pressure.current, max: pressure.max, others };
          }
        } else {
          log(`[container] ${name} is nearly out of process slots (${use})${others ? ` and ${others} other run(s) are active inside` : ""} — leaving it`);
          processPressure = { current: pressure.current, max: pressure.max, others };
        }
      }
      checkAbort(signal);

      let created = false;
      let started = false;
      if (!info.exists || info.status === "missing") {
        await reaper.reserveSlot(name, { maxRunning: target.settings?.maxRunning ?? 8, announce, signal });
        checkAbort(signal);
        prepareHostSide(target);
        slowTimer = announceAfter(announce, "Warming up this channel's container — the first run takes a few seconds.");
        await createContainer(caps, target, fingerprint, mountFingerprint);
        created = true;
        started = true;
      } else if (info.status !== "running") {
        await reaper.reserveSlot(name, { maxRunning: target.settings?.maxRunning ?? 8, announce, signal });
        checkAbort(signal);
        prepareHostSide(target);
        const hadLeases = othersInside() > 0;
        slowTimer = announceAfter(announce, "Restarting this channel's container…");
        // An operator-home container binds back individual entries of the operator's login
        // directories, fixed at create time and left out of both fingerprints. One deleted on the
        // host while the container was stopped makes `start` fail on the missing source (podman) or
        // invent it as a root-owned directory (docker), and nothing else would ever rebuild it. So
        // check the create-time bind sources first, and rebuild once more on a start that still
        // fails on a missing path. The HOME volume is kept; only the container is replaced.
        const homeGrant = operatorHomeGranted(target);
        let rebuild = homeGrant ? await missingBindSources(caps, name) : [];
        if (!rebuild.length) {
          try {
            await startContainer(caps, name, { signal });
          } catch (error) {
            checkAbort(signal);
            if (!homeGrant || !MISSING_SOURCE_START_ERROR.test(String(error?.message || ""))) throw error;
            rebuild = [String(error.message)];
          }
        }
        if (rebuild.length) {
          log(`[container] ${name} binds host paths that no longer exist (${rebuild.slice(0, 3).join(", ")}${rebuild.length > 3 ? ", …" : ""}) — recreating it`);
          await removeContainer(caps, name, { preserveLeases: true });
          prepareHostSide(target);
          await createContainer(caps, target, fingerprint, mountFingerprint);
          created = true;
        }
        started = true;
        if (hadLeases) {
          announceOnce(announce, "The channel container had stopped — background processes from the previous session were lost.");
        }
      }

      reaper.markRunning(name, target);
      checkAbort(signal);
      return { created, started, warmupMs: now() - startedAt, reclaimed, processPressure };
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
      waiters.delete(waiter);
      if (!waiters.size) preparing.delete(name);
      release?.();
    }
  }

  // After an engine process died: was this container's process limit the reason? Read fresh (the
  // container may have been restarted since ensureUp), from the host, with no exec.
  // → { current, max, exhausted, full, denied } | null. `denied` counts the process/thread starts the
  // limit refused since this turn's ensureUp — evidence that survives a tree that has since died
  // and freed its slots.
  async function processLimitStatus(target) {
    const name = target?.container?.name;
    if (!name) return null;
    const caps = await cli.probe(target.settings, { image: target.settings?.image });
    if (!caps.ok) return null;
    const info = await inspectByRef(caps, name);
    const counters = await pidsCountersFor(info);
    if (!counters) return null;
    const pressure = pidsPressure(counters);
    if (pressure.max == null) return null;
    const baseline = target.container.pidsBaseline;
    // A different init pid is a restarted container: its counters started from zero.
    const before = baseline && baseline.pid === info.pid ? baseline.deniedTotal : 0;
    return {
      current: pressure.current, max: pressure.max, exhausted: pressure.exhausted,
      // AT the limit right now — unlike `exhausted` (the 85% early warning), this alone is evidence.
      full: pressure.current >= pressure.max,
      denied: Math.max(0, counters.deniedTotal - before),
    };
  }

  async function destroy(target, { volumes = false, strictVolumes = false, reason = "" } = {}) {
    const name = target?.container?.name;
    if (!name) return;
    const caps = await cli.probe(target.settings, { image: target.settings?.image });
    if (!caps.ok) throw new Error(caps.reason);
    const channelVolumes = [target.container.homeVolume, ...Object.values(target.container.tmpVolumes || {})];
    await removeContainer(caps, name, { volumes: volumes ? channelVolumes : "", strictVolumes });
    const siblings = await listOurContainers(caps);
    if (!siblings.some((entry) => entry.status === "running" && entry.labels[LABEL_CHANNEL] === target.slug && entry.labels[LABEL_PLATFORM] === target.platform)) {
      await releaseEgressFor(target);
    }
    log(`[container] removed ${name}${volumes ? " and its HOME and temp volumes" : ""}${reason ? ` (${reason})` : ""}`);
  }

  // Boot reconcile: every engine process inside a RUNNING container belonged to the previous
  // daemon, which can no longer read their stdout — restart recovery replays those turns. Sweep the
  // foreground and warm groups only; a detached background job is meant to survive a restart.
  async function bootReconcile(settings, { sweepKinds = ["run", "warm"], artifactRoots = runtimeArtifactRoots() } = {}) {
    // First, and host-side over BOTH artifact roots (channels whose container is not running
    // included): every Antigravity run home the previous daemon left — a turn's or an SSH
    // session's, holding a real sign-in copy — goes, whatever its age, before any turn or SSH
    // session of this daemon can start (agy-run-home.ts removeLeftoverAgyRunHomes).
    const agyHomes = removeLeftoverAgyRunHomes(artifactRoots, { log });
    if (agyHomes.removed) log(`[container] boot reconcile: removed ${agyHomes.removed} Antigravity run home(s) left by the previous daemon`);
    const caps = await cli.probe(settings, { image: settings?.image });
    if (!caps.ok) return { ok: false, reason: caps.reason, running: [], swept: [], dead: [] };
    const containers = await listOurContainers(caps);
    // A container the previous daemon's stop took down with it (service-unit.js) is still listed
    // as running, or as stopping when something tried to stop the corpse. Registering it idle
    // would only have the reaper `stop` it into a permanent "stopping"; remove it now and let its
    // channel's next message create a fresh one (the HOME and temp volumes are kept).
    const dead = [];
    for (const entry of containers) {
      if (!["running", "stopping"].includes(entry.status) || !(entry.pid > 1) || pidAlive(entry.pid)) continue;
      try {
        await removeContainer(caps, entry.name);
        dead.push(entry.name);
      } catch (error) {
        log(`[container] boot reconcile could not remove dead container ${entry.name}: ${error?.message || error}`);
      }
    }
    if (dead.length) {
      log(`[container] boot reconcile: ${dead.length} container(s) were listed as running with their processes gone `
        + `(${dead.join(", ")}) — removed; each is recreated on its channel's next message`);
    }
    const running = containers.filter((entry) => entry.status === "running" && !dead.includes(entry.name) && (!(entry.pid > 1) || pidAlive(entry.pid)));
    // The sweeps run side by side, at most BOOT_SWEEP_CONCURRENCY at a time (rootless podman
    // serializes on its own locks, so an unbounded fan-out only queues there): one container that
    // is slow to sweep, fails or times out no longer delays every container after it. The results
    // are read back in the listing's order, so `swept` and the registrations below keep it.
    const sweepStarted = performance.now();
    const results = await mapBounded(running, BOOT_SWEEP_CONCURRENCY, async (entry) => {
      try {
        return await cli.runWith(caps, ["exec", entry.name, "cg-sweep", ...sweepKinds], { timeoutMs: 60_000 });
      } catch (error) {
        return { code: -1, stdout: "", stderr: String(error?.message || error) };
      }
    });
    const swept = [];
    for (const [index, entry] of running.entries()) {
      const result = results[index];
      if (result.code === 0) swept.push({ name: entry.name, ids: String(result.stdout || "").trim().split("\n").filter(Boolean) });
      else log(`[container] boot sweep of ${entry.name} failed: ${String(result.stderr || "").trim()}`);
      // External editor leases survive a daemon restart. Reconstruct the narrow target facts the
      // reaper needs from our authenticated container labels so it can still validate their signed
      // markers rather than treating the attached editor as idle after boot.
      const slug = entry.labels[LABEL_CHANNEL] || "";
      const platform = entry.labels[LABEL_PLATFORM] || "";
      const leaseTarget = slug ? {
        slug, platform, artifactDir: runtimeArtifactDir(slug, platform, entry.name.startsWith("cgp2-") ? "project" : "admin"), container: { name: entry.name },
      } : null;
      reaper.markRunning(entry.name, leaseTarget, { lastActivity: now() });
      if (leaseTarget) sweepRunCredentials(leaseTarget);
    }
    if (running.length) log(`[container] boot reconcile: ${running.length} running container(s) swept and registered idle in ${((performance.now() - sweepStarted) / 1000).toFixed(1)}s`);
    return { ok: true, reason: "", running: running.map((entry) => entry.name), swept, dead, containers };
  }

  return {
    ensureUp, destroy, stopContainer, removeContainer, listOurContainers, bootReconcile, processLimitStatus,
    inspect: inspectByRef, settleTarget, prepareHostSide,
  };
}

// How many running containers the boot reconcile sweeps at once.
export const BOOT_SWEEP_CONCURRENCY = 8;

// Run `task` over `items` with at most `limit` in flight; the results keep the items' order.
async function mapBounded(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// A slow create/start must SAY it is slow — silence that looks like death is the bug the gateway's
// heartbeat rules exist to prevent. Returns a timer the caller clears when the work finishes.
function announceAfter(announce, text, ms = 2_000) {
  if (typeof announce !== "function") return null;
  const timer = setTimeout(() => announceOnce(announce, text), ms);
  timer.unref?.();
  return timer;
}

function announceOnce(announce, text) {
  if (typeof announce !== "function") return;
  try {
    announce(text);
  } catch {
    /* announcing must never fail a run */
  }
}

// The `container` runtime backend: one long-lived Linux container per channel, engine processes
// exec'd into it. Everything a caller needs is on the RuntimeTarget; everything this package needs
// to talk to a container CLI is behind one injectable exec, so the whole backend is unit-testable
// without a container daemon.
//
// Fail-closed is the rule (CLAUDE.md): no CLI, no image, no engine login ⇒ the run ends with a
// message naming the remedy. It NEVER silently falls back to the host backend — only the explicit
// gateway kill switch does that, in resolve.js.
import { audienceArtifactDir } from "./audience.ts";
import { channelArtifactDir, gatewayCheckoutDir, runtimeSocketDir } from "../../config/paths.js";
import { containerLabels, containerName, homeVolumeName, tmpVolumeNames, runtimeArtifactDir } from "./names.js";
import { createContainerCli } from "./cli.js";
import { createContainerImage } from "./image.js";
import { createContainerLifecycle, buildMounts, containerFingerprint, volumeHostPath } from "./lifecycle.js";
import { createContainerExec } from "./exec.js";
import { createContainerCarry, shellQuote } from "./carry.js";
import { createContainerState } from "./state.js";
import { createContainerHomeVolume } from "./home-volume.ts";
import { createContainerReaper } from "./reaper.js";
import { codexAuthCandidates, codexAuthIdentity, credentialError, credentialNotes, intendedCredentialModes } from "./credentials.js";
import { containerImagePaths, IMAGE_HELPERS, IMAGE_SPEC_VERSION } from "./image-paths.js";
import { egressPlanFor } from "./egress-hook.js";
import { engineCodexHome } from "../../engines/registry.js";
import { channelHistoryRoot } from "./history.js";
import { CONTAINER_DEFAULT_PIDS_LIMIT } from "./pids-pressure.js";
import { createServiceUnitInspector } from "./service-unit.js";

export { credentialError, credentialNotes } from "./credentials.js";
export { containerFingerprint } from "./lifecycle.js";
export { egressActive, egressErrorFor, egressModeOf, egressPlanFor, setEgressProvider } from "./egress-hook.js";
export { egressEnv } from "./egress-env.js";
export * from "./image-paths.js";

let logFn = (message) => console.log(message);
const log = (message) => logFn(message);

let context = null;
let bootSettings = null;
// Whether a stop of the daemon's own systemd unit takes the containers with it (service-unit.js).
let serviceUnit = createServiceUnitInspector();
async function serviceUnitFacts(caps, containers = []) {
  try {
    const facts = await serviceUnit.inspect({
      cgroupManager: caps?.cgroupManager || "",
      containerPids: containers.filter((entry) => entry.status === "running").map((entry) => entry.pid),
    });
    return { unit: facts.unit, scope: facts.scope, killMode: facts.killMode, killsContainers: facts.killsContainers, advice: facts.advice };
  } catch {
    return { unit: "", scope: "", killMode: "", killsContainers: false, advice: "" };
  }
}

function buildContext({ exec = undefined, now = undefined, pollMs = undefined, sweepMs = undefined } = {}) {
  const holder = {};
  holder.cli = createContainerCli({ exec, now, log });
  holder.image = createContainerImage({ cli: holder.cli, now });
  holder.reaper = createContainerReaper({
    now,
    log,
    sweepMs,
    // Late-bound: the reaper stops containers, the lifecycle owns how.
    stopContainer: (name, opts) => holder.lifecycle.stopContainer(name, { ...opts, settings: opts?.target?.settings || bootSettings }),
  });
  holder.lifecycle = createContainerLifecycle({ cli: holder.cli, image: holder.image, reaper: holder.reaper, log, now });
  holder.exec = createContainerExec({ cli: holder.cli, lifecycle: holder.lifecycle, reaper: holder.reaper, log, pollMs });
  holder.carry = createContainerCarry({ exec: holder.exec, lifecycle: holder.lifecycle, log });
  holder.state = createContainerState({ exec: holder.exec, lifecycle: holder.lifecycle, log });
  holder.homeVolume = createContainerHomeVolume({ exec: holder.exec, lifecycle: holder.lifecycle, log });
  return holder;
}

function runtime() {
  if (!context) context = buildContext({});
  return context;
}

// Test seam: swap the process-execution primitive (and the clock) for a fake CLI. Never called by
// the daemon.
export function __setContainerRuntime(options = {}) {
  if (options.log) logFn = options.log;
  if (options.serviceUnit) serviceUnit = options.serviceUnit;
  context = buildContext(options);
  return context;
}

export function __resetContainerRuntime() {
  context?.exec?.clearTimers?.();
  context?.reaper?.stopTimer?.();
  context = null;
  bootSettings = null;
  logFn = (message) => console.log(message);
  serviceUnit = createServiceUnitInspector();
}

export const containerBackend = Object.freeze({
  id: "container",

  // The pre-spawn credential gate the runners and run.js call (optional in the contract — the host
  // backend has none). Without it on the backend object the fail-closed check silently became a
  // no-op: a container with no Claude login or no Codex sign-in would reach the engine instead of
  // ending the turn with the remedy. Found by the docs review; guarded by test/runtimes-core.
  credentialError(target, engineId) {
    return credentialError(target, engineId);
  },

  capabilities: Object.freeze({
    isolated: true,
    processGroups: true,
    detachedSurvivesDaemon: true,
    persistentHome: true,
  }),

  // PURE. Everything here is derivable from the base target, its settings snapshot, the daemon's
  // own uid/gid and the egress service's registered state (egress-hook.js — in-memory, no I/O). The three facts that need I/O — the resolved image id, whether cgroup limits are
  // actually delegated, and which engine credentials exist — are SETTLED by ensureUp() before the
  // fingerprint is computed and before anything is created.
  prepareTarget(base) {
    // Fail closed for daemon callers that did not resolve a verified author scope.
    base = { ...base, runtimeScope: base.runtimeScope === "admin" && base.audience?.kind !== "project" ? "admin" : "project" };
    const settings = base.settings || {};
    const name = containerName(base);
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    // The egress plan: whether the daemon's per-channel proxy is this container's network, and
    // which network mode it is created with. Asked with the base's own backend identity (this
    // backend is isolated by definition).
    const egress = egressPlanFor({ ...base, backend: "container", runtime: containerBackend });
    const gid = typeof process.getgid === "function" ? process.getgid() : null;
    const container = {
      name,
      homeVolume: homeVolumeName(base),
      // Conversation files are channel-owned; HOME still isolates credentials and configuration.
      sharedHistory: !base.audience,
      historyRoot: base.audience ? "" : channelHistoryRoot(base),
      // The persistent /tmp and /var/tmp volumes, keyed by mount kind (lifecycle.js).
      tmpVolumes: tmpVolumeNames(base),
      // Host volume location for legacy adoption discovery only. Usage reads inside the
      // runtime; this location is commonly unreadable under rootless Podman.
      homeVolumeHostPath: volumeHostPath(runtime().cli.peek(), homeVolumeName(base)),
      image: String(settings.image || ""),
      // `--network none` by default: the container's only way out is the daemon's egress proxy over
      // its per-channel socket (the control MCP and the remote-MCP relay ride the other socket), so
      // a tool that ignores HTTPS_PROXY has no network at all and the "Allow network" switch is
      // proxy POLICY, live on the next request. "bridge" only for the legacy `containerEgressMode`
      // escape or a channel an admin gave raw sockets (`rawNetwork`); the proxy env stays set there.
      network: egress.network,
      egress,
      uid,
      gid,
      uidStrategy: "user", // settled from the CLI probe
      credentialMode: intendedCredentialModes(settings, { egressActive: egress.active === true }),
      limits: {
        pidsLimit: Number(settings.pidsLimit) || CONTAINER_DEFAULT_PIDS_LIMIT,
        memory: String(settings.memory || ""),
        cpus: String(settings.cpus || ""),
      },
      appliedLimits: null,
      imageId: "",
      imageVersion: "",
      fingerprint: "",
      mountFingerprint: "",
      recreatePending: false,
      mounts: [],
      labels: {},
      // Image facts, from the one module that mirrors the Containerfile. Runners read these off
      // the target instead of keeping a second copy of the same strings.
      ...containerImagePaths(),
    };
    // The shared Codex home, kept beside the selected engine's own: a turn that moves to another
    // license of the channel's pool must not run in the first license's directory (run.js
    // targetForEngine).
    container.baseCodexHome = container.codexHome;
    const selectedDir = engineCodexHome(base.meta?.engine, container);
    if (selectedDir) container.codexHome = selectedDir;
    const target = {
      ...base,
      backend: "container",
      runtime: containerBackend,
      artifactDir: base.audience ? audienceArtifactDir(name) : base.artifactDir || runtimeArtifactDir(base.slug, base.platform, base.runtimeScope),
      socketDir: runtimeSocketDir(),
      // The declared credential source; ensureUp replaces it with the resolved real path, or drops
      // the mount when the gateway has no Codex login at all. Behind the egress proxy there is no
      // mount to declare: Codex is relayed (credentials.js "relay").
      codexAuthFile: egress.active ? "" : codexAuthCandidates()[0],
      container,
    };
    container.mounts = buildMounts(target);
    container.labels = containerLabels(target, { fingerprint: "", image: container.image });
    return target;
  },

  async ensureUp(target, opts = {}) {
    return runtime().lifecycle.ensureUp(target, opts);
  },

  spawn(target, spec) {
    return runtime().exec.spawn(target, spec);
  },

  async probe(child) {
    return runtime().exec.probe(child);
  },

  async signal(child, signal = "SIGTERM") {
    return runtime().exec.signal(child, signal);
  },

  acquireLease(target, lease = {}) {
    return runtime().reaper.acquireLease(target, lease);
  },

  async destroy(target, opts = {}) {
    return runtime().lifecycle.destroy(target, opts);
  },

  fingerprint(target) {
    return containerFingerprint(target);
  },

  async describe(target) {
    const r = runtime();
    const c = target?.container || {};
    const base = {
      backend: "container",
      containerName: c.name || "",
      image: c.image || "",
      imageVersion: c.imageVersion || "",
      credentialMode: { ...(c.credentialMode || {}) },
      notes: credentialNotes(target),
      leases: c.name ? r.reaper.leaseCount(c.name) : 0,
    };
    if (!c.name) return { ...base, state: "unknown", reason: "target has no container" };
    let caps;
    try {
      caps = await r.cli.probe(target.settings, { image: target.settings?.image });
    } catch (error) {
      return { ...base, state: "unknown", reason: String(error?.message || error) };
    }
    if (!caps.ok) return { ...base, state: "unavailable", reason: caps.reason };
    let info;
    try {
      info = await r.lifecycle.inspect(caps, c.name);
    } catch (error) {
      return { ...base, state: "unknown", reason: String(error?.message || error) };
    }
    if (!info.exists) return { ...base, state: "missing", warm: false };
    const described = {
      ...base,
      state: info.status,
      upSince: info.startedAt,
      warm: info.status === "running",
      imageId: info.imageId,
      fingerprintMatch: c.fingerprint ? info.fingerprint === c.fingerprint : null,
      // The half that decides whether a stale container may still be USED: false means it is bound
      // to host paths this channel no longer runs in, and the next turn rebuilds it rather than
      // exec'ing into it.
      mountsMatch: c.mountFingerprint ? info.mountFingerprint === c.mountFingerprint : null,
      recreatePending: Boolean(c.recreatePending),
    };
    // Codex shares ONE auth file with the gateway and every other container channel. If the host
    // has since replaced that file (a fresh `codex login` writes a new inode), a running container
    // is still holding the old one — say so rather than let a stale login look healthy.
    if (info.status === "running" && c.credentialMode?.codex === "shared-file" && c.codexAuthFile) {
      const host = codexAuthIdentity(c.codexAuthFile);
      try {
        const seen = await r.exec.runExec(target, [c.name, "stat", "-c", "%i:%s", "/home/agent/.codex/auth.json"], { retry: false, timeoutMs: 10_000 });
        const [ino, size] = String(seen.stdout || "").trim().split(":");
        described.codexAuth = seen.code === 0 && host
          ? { shared: true, current: ino === host.ino, hostIno: host.ino, containerIno: ino || "", size: Number(size) || 0 }
          : { shared: true, current: null };
      } catch {
        described.codexAuth = { shared: true, current: null };
      }
    }
    return described;
  },

  // The copy-pasteable command an operator runs on the gateway machine to take over this
  // channel's session by hand: the attach helper (scripts/attach-terminal.ts), run in the
  // gateway's checkout, which asks the daemon to bring the container up and hold it with the
  // relayed logins the egress proxy admits (gateway/terminal-attach.ts) — a bare `podman exec`
  // finds an idle channel's container stopped, and its proxy refuses the relayed login as
  // `channel-idle`. It names the conversation (its id, else its folder slug), the lane the session
  // lives in (admin and project authors have separate containers and HOME volumes), the clean
  // workspace for a `/clean` thread and the session's license, then the engine's own command.
  resumeCommand(target, { baseCommand, engine = "" } = {}) {
    const words = [
      "npm", "run", "-s", "attach", "--", shellQuote(String(target?.meta?.channelId || target?.slug || "")),
      "--lane", target?.runtimeScope === "admin" ? "admin" : "project",
      ...(target?.audience?.kind === "project" ? ["--project-session"] : []),
      ...(target?.audience?.kind === "private" ? ["--private-owner", shellQuote(target.audience.ownerId)] : []),
      ...(target?.meta?.cleanMode ? ["--clean"] : []),
      ...(engine ? ["--engine", shellQuote(String(engine))] : []),
      "--", baseCommand,
    ];
    return `cd ${shellQuote(gatewayCheckoutDir())} && ${words.join(" ")}`;
  },

  helperCommand(target, name) {
    const helper = IMAGE_HELPERS[name];
    if (!helper) throw new TypeError(`unknown runtime helper "${name}"`);
    return { command: helper.command, args: [...helper.args] };
  },

  // The carry pair (contract.js OPTIONAL_METHODS): a thread's engine-native history follows it
  // when its channel changes runtime backend. Both halves go through the bind-mounted artifact
  // dir — the daemon cannot touch the HOME volume itself. See ./carry.js.
  async copyIn(target, entries, opts = {}) {
    return runtime().carry.copyIn(target, entries, opts);
  },

  async copyOut(target, entries, opts = {}) {
    return runtime().carry.copyOut(target, entries, opts);
  },

  // The relayed Codex login file (contract.js OPTIONAL_METHODS): staged through the artifact dir
  // and renamed into place inside the HOME volume, which the daemon cannot open directly.
  async writeHomeFile(target, entry) {
    return runtime().carry.writeHomeFile(target, entry);
  },

  // The HOME skill folders an engine loads on its own (contract.js OPTIONAL_METHODS): moved aside
  // through the artifact dir under a lease of its own, so the idle reaper cannot stop the
  // container mid-move. See ./home-volume.ts.
  async moveAsideHomeSkills(target, options) {
    const lease = runtime().reaper.acquireLease(target, { kind: "run" });
    try {
      return await runtime().homeVolume.moveAsideHomeSkills(target, { ...options, lease });
    } finally {
      lease.release();
    }
  },

  // The read-only twin (contract.js OPTIONAL_METHODS): which engine state files this channel's
  // container holds, and the first lines of each. `/resume` adoption asks this because the HOME
  // volume itself is unreachable from the daemon — see ./state.js.
  async inspectUsage(target, request) {
    return runtime().state.inspectUsage(target, request);
  },

  async inspectResources(target, request) {
    return runtime().state.inspectResources(target, request);
  },

  // Was the process limit why an engine process just died? Read from the host (pids-pressure.js):
  // the in-container probe above needs a process slot, which is the one thing a full container
  // does not have.
  async inspectProcessLimit(target) {
    return runtime().lifecycle.processLimitStatus(target);
  },

  async inspectState(target, request) {
    return runtime().state.inspectState(target, request);
  },
});

// ── Daemon wiring (server.js calls these) ─────────────────────────────────────────────────────

// Probe the CLI once, check the image, reconcile whatever the previous daemon left running, and
// start the idle reaper. Never throws: a host with no container CLI must still boot, with the
// reason legible in the log and in /api/health.
export async function bootContainerRuntime({ settings, log: logger } = {}) {
  if (logger) logFn = logger;
  bootSettings = settings || null;
  const r = runtime();
  const status = { cli: null, image: null, reconciled: null, service: null };
  try {
    status.cli = await r.cli.probe(settings || {}, { image: settings?.image, force: true });
  } catch (error) {
    status.cli = { ok: false, reason: String(error?.message || error) };
  }
  if (!status.cli.ok) {
    log(`[container] no usable container CLI — ${status.cli.reason}`);
    return status;
  }
  log(`[container] ${status.cli.kind} ${status.cli.version}${status.cli.rootless ? " (rootless)" : ""} via ${status.cli.bin}, uid strategy ${status.cli.uidStrategy}${status.cli.cgroupLimits ? "" : ", resource limits not verified"}`);
  try {
    status.image = await r.image.inspect(status.cli, settings || {}, { force: true });
    if (!status.image.present) log(`[container] WARNING: ${status.image.reason}`);
    // A built image older than this checkout's spec still RUNS — the fingerprint follows the image
    // id, not the spec — but it is missing whatever the newer spec adds (a wider PATH, a packaging
    // toolchain). Say so once at boot instead of leaving an operator to discover it as "pip is not
    // installed" inside a channel.
    else if (status.image.version && status.image.version !== IMAGE_SPEC_VERSION) {
      log(`[container] the built image is spec ${status.image.version} but this checkout expects ${IMAGE_SPEC_VERSION} — run \`npm run build:image\` to pick up this build's channel toolchain`);
    }
  } catch (error) {
    status.image = { present: false, reason: String(error?.message || error) };
  }
  try {
    status.reconciled = await r.lifecycle.bootReconcile(settings);
  } catch (error) {
    log(`[container] boot reconcile failed: ${error?.message || error}`);
    status.reconciled = { ok: false, reason: String(error?.message || error) };
  }
  // Said once per boot, where an operator reads why containers keep being recreated: the daemon
  // cannot change its own unit, so it names the host command that does.
  status.service = await serviceUnitFacts(status.cli, (status.reconciled?.containers || []).filter((entry) => !status.reconciled?.dead?.includes(entry.name)));
  if (status.service.advice) log(`[container] WARNING: ${status.service.advice}`);
  r.reaper.startTimer();
  return status;
}

// The argv for a ONE-SHOT confined command that daemon-side tools use when they must touch a
// channel folder with a host credential (the Google Drive sync). It runs in the channel image with
// the daemon user's own uid mapping, every capability dropped, no new privileges, and ONLY the
// given binds: a symlink planted in the channel folder then resolves inside this throwaway
// container, never onto the host (QA-0925 review: rclone on the host wrote Drive files through a
// work-folder symlink to anywhere the daemon user could write). `binds` are
// { source, target = source, readOnly }.
// `name` lets the caller force-remove the container if its client is killed (a killed `podman run`
// client leaves the container running).
export async function confinedCommandArgv({ binds = [], entrypoint, args = [], settings = null, name = "" } = {}) {
  const r = runtime();
  const effective = settings || bootSettings || {};
  const caps = await r.cli.probe(effective, { image: effective.image });
  if (!caps.ok) throw new Error(`no usable container runtime (${caps.reason})`);
  const image = String(effective.image || "").trim() || "channelgate/runtime:latest";
  const argv = [caps.bin, "run", "--rm", "--pull=never"];
  if (name) argv.push("--name", name);
  if (caps.supportsInit) argv.push("--init");
  if (caps.uidStrategy === "keep-id") argv.push("--userns=keep-id");
  else if (typeof process.getuid === "function") argv.push("--user", `${process.getuid()}:${process.getgid()}`);
  argv.push("--cap-drop", "ALL", "--security-opt", "no-new-privileges");
  for (const bind of binds) {
    argv.push("-v", `${bind.source}:${bind.target || bind.source}${bind.readOnly ? ":ro" : ""}`);
  }
  if (entrypoint) argv.push("--entrypoint", entrypoint);
  argv.push(image, ...args);
  return argv;
}

// The container CLI the one-shot confined commands run under, or "" when none is usable. Lets a
// daemon-side caller find (and remove) its own one-shot containers by name, e.g. a Drive sync pass
// that outlived the daemon restart which killed its client.
export async function confinedCommandCli(settings = null) {
  const effective = settings || bootSettings || {};
  try {
    const caps = await runtime().cli.probe(effective, { image: effective.image });
    return caps.ok ? caps.bin : "";
  } catch {
    return "";
  }
}

export function stopContainerRuntime() {
  if (!context) return;
  context.reaper.stopTimer();
  context.exec.clearTimers();
}

// The /api/health payload. Cheap: the CLI probe is cached, and the container listing is one `ps`
// plus one `inspect`.
export async function containerRuntimeStatus(settings = bootSettings) {
  const r = runtime();
  const effective = settings || bootSettings || {};
  const out = {
    cli: { bin: "", kind: "", rootless: false, version: "", ok: false, reason: "not probed" },
    image: { ref: String(effective?.image || ""), id: "", present: false, reason: "" },
    running: 0,
    containers: [],
  };
  let caps;
  try {
    caps = await r.cli.probe(effective, { image: effective?.image });
  } catch (error) {
    out.cli.reason = String(error?.message || error);
    return out;
  }
  out.cli = {
    bin: caps.bin, kind: caps.kind, rootless: caps.rootless, version: caps.version,
    uidStrategy: caps.uidStrategy, cgroupLimits: caps.cgroupLimits, ok: caps.ok, reason: caps.reason,
  };
  if (!caps.ok) return out;
  try {
    const img = await r.image.inspect(caps, effective);
    out.image = { ...img };
  } catch (error) {
    out.image.reason = String(error?.message || error);
  }
  try {
    const listed = await r.lifecycle.listOurContainers(caps);
    const leases = new Map(r.reaper.snapshot().map((entry) => [entry.name, entry]));
    out.containers = listed.map((entry) => ({
      name: entry.name,
      slug: entry.labels["cg.channel"] || "",
      platform: entry.labels["cg.platform"] || "",
      state: entry.status,
      upSince: entry.startedAt,
      image: entry.labels["cg.image"] || "",
      imageId: entry.imageId || "",
      awaitingImage: Boolean(out.image.id && entry.imageId !== out.image.id),
      leases: leases.get(entry.name)?.leases ?? 0,
      idleMs: leases.get(entry.name)?.idleMs ?? null,
    }));
    out.running = out.containers.filter((entry) => entry.state === "running").length;
    out.awaitingImage = out.containers.filter((entry) => entry.awaitingImage).length;
    out.service = await serviceUnitFacts(caps, listed);
  } catch (error) {
    out.cli.reason = out.cli.reason || String(error?.message || error);
  }
  return out;
}

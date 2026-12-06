// Settings → Gateway & runtime: the public address, the container runtime and the Danger zone
// (bulk resets and the daemon restart), ported from the admin shell (public/index.html markup,
// public/app.js paint/read, paintContainerRuntimeHealth and the Danger zone handlers).
import { h } from "../../kit/dom.ts";
import type { Form, Settings, SettingsContext, SettingsSection } from "./context.ts";
import { byId, clearToggle, isArmed, secretField, tokenState } from "./fields.ts";
import { restartDaemon } from "./restart.ts";

// The read-only status line under the Container runtime card: what the daemon found on this host,
// so "I enabled it and nothing happens" is answerable without reading the boot log.
export function containerRuntimeText(state: Settings | null | undefined): string {
  if (!state) return "Status unavailable — the health endpoint did not answer.";
  const cli = state.cli || {};
  const image = state.image || {};
  const bits: string[] = [];
  if (!cli.ok) bits.push(`No usable container CLI — ${cli.reason || "none found"}.`);
  else {
    const who = `${cli.kind || cli.bin || "container CLI"}${cli.version ? ` ${cli.version}` : ""}${cli.rootless ? " (rootless)" : ""}`;
    bits.push(`${who} · ${state.running || 0} channel container${state.running === 1 ? "" : "s"} running.`);
    bits.push(image.present ? `Image ${image.ref} ready.` : `Image ${image.ref || "(unset)"} is not built — ${image.reason || "run npm run build:image on the gateway host"}.`);
  }
  if (image.desiredToolchain || image.toolchain) {
    for (const [name, wanted] of Object.entries(image.desiredToolchain || {})) {
      if (name !== "@openai/codex" && name !== "@anthropic-ai/claude-code") continue;
      bits.push(`${name === "@openai/codex" ? "Codex" : "Claude"}: built ${image.toolchain?.[name] || "unknown"}, desired ${wanted}.`);
    }
    if (image.needsRebuild) bits.push(image.managed ? "Image rebuild required; run Update to retry." : "Custom image needs an operator rebuild.");
    if (state.awaitingImage) bits.push(`${state.awaitingImage} container(s) awaiting the built image; adopted on the next idle start.`);
  }
  if (state.socket && state.socket.listening === false) bits.push("The gateway control socket is not listening — container runs would have no gateway tools.");
  if (state.service?.advice) bits.push(state.service.advice);
  return bits.join(" ");
}

const lines = (value: string) => value.split("\n").map(line => line.trim()).filter(Boolean);

export function systemSection(ctx: SettingsContext): SettingsSection & { loadHealth(): Promise<void> } {
  const element = h("section", { class: "setsec", attrs: { id: "set-system" }, dataset: { sec: "system", group: "Administration" }, aria: { labelledby: "set-system-h" } },
    h("header", { class: "setsec-head" }, h("h3", { attrs: { id: "set-system-h" } }, "Gateway & runtime")),
    h("article", { class: "setcard" },
      h("h4", null, "Public URL"),
      h("p", { class: "desc" }, "Used for public callbacks and approval links."),
      h("label", { class: "field" },
        h("span", null, "Public URL (the daemon's externally-reachable base URL)"),
        h("input", { attrs: { id: "set-public-url", type: "text", placeholder: "https://gateway.makeitfuture.com" } })),
      h("label", { class: "field" },
        h("span", null,
          "iPhone app identifiers for passkeys (",
          h("code", null, "<Team ID>.<bundle id>"),
          ", comma-separated; published at ",
          h("code", null, "/.well-known/apple-app-site-association"),
          ")"),
        h("input", { attrs: { id: "set-apple-app-ids", type: "text", placeholder: "ABCDE12345.com.example.channelgate" } })),
      h("label", { class: "field" },
        h("span", null, "Behind a reverse proxy — which header names the real client (login and approval-link backoff)"),
        h("select", { attrs: { id: "set-trust-proxy" } },
          h("option", { attrs: { value: "" } }, "None — the connecting address is the client"),
          h("option", { attrs: { value: "cloudflare" } }, "Cloudflare tunnel (CF-Connecting-IP)"),
          h("option", { attrs: { value: "xff" } }, "nginx / caddy / other (last X-Forwarded-For hop)"))),
      h("p", { class: "desc" }, "Trust only a proxy you control that sets this header on every request.")),
    h("details", { class: "setcard" },
      h("summary", null, h("h4", null, "Container runtime")),
      h("p", { class: "desc" },
        "Channel containers require Podman or Docker and the gateway runtime image. Admin-mode channels run in their container too."),
      h("div", { class: "setfield-grid" },
        h("label", { class: "field" },
          h("span", null, "Container CLI"),
          h("select", { attrs: { id: "set-container-cli" } },
            h("option", { attrs: { value: "auto" } }, "Auto — prefer podman, else docker"),
            h("option", { attrs: { value: "podman" } }, "podman"),
            h("option", { attrs: { value: "docker" } }, "docker"))),
        h("label", { class: "field" },
          h("span", null, "Image reference"),
          h("input", { attrs: { id: "set-container-image", type: "text", placeholder: "channelgate/runtime:latest" } })),
        h("label", { class: "field" },
          h("span", null, "Stop an idle channel container after (minutes)"),
          h("input", { attrs: { id: "set-container-idle", type: "number", min: "1", max: "1440", step: "1", placeholder: "10" } })),
        h("label", { class: "field" },
          h("span", null, "Max containers running at once — the least recently used is stopped past this"),
          h("input", { attrs: { id: "set-container-max", type: "number", min: "1", max: "500", step: "1", placeholder: "8" } }),
          h("em", { class: "state" }, "Counts containers, not agent runs. Set parallel agent runs under Agent defaults.")),
        h("label", { class: "field" },
          h("span", null, "Process limit per container (pids)"),
          h("input", { attrs: { id: "set-container-pids", type: "number", min: "64", max: "65536", step: "1", placeholder: "4096" } })),
        h("label", { class: "field" },
          h("span", null, "Memory limit — e.g. ", h("code", null, "2g"), ", ", h("code", null, "512m"), " (blank = no limit)"),
          h("input", { attrs: { id: "set-container-memory", type: "text", placeholder: "blank = no limit" } })),
        h("label", { class: "field" },
          h("span", null, "CPU limit — e.g. ", h("code", null, "1.5"), " (blank = no limit)"),
          h("input", { attrs: { id: "set-container-cpus", type: "text", placeholder: "blank = no limit" } }))),
      h("label", { class: "toggle" },
        h("input", { attrs: { type: "checkbox", id: "set-container-full-access-home" } }),
        " ",
        h("strong", null, "Admin channels can access the host home."),
        " Gives current organization admins in Admin channels read-write access to the gateway user’s home directory: other channel folders and memory, repositories, gateway logs, metadata, and credential stores. Other members keep Worker permissions in a separate project container with isolated HOME, temporary files, artifacts and engine histories. This does not grant host root access. Off keeps Admin channels confined to their own channel folder. Changing it reconciles the admin containers at their next turn."),
      h("label", { class: "field" },
        h("span", null,
          "Additional allowed roots for working and additional folders (one absolute path per line; blank = only the gateway user's home)"),
        h("textarea", { attrs: { id: "set-fs-roots", rows: "3", placeholder: "/mnt/shares\n/srv/projects" } }),
        h("em", { class: "state" },
          "Channel working folders and additional folders may be chosen from the gateway user's home and from these directories. Each must exist on the gateway host; the gateway's own runtime, SSH and login directories are refused.")),
      h("label", { class: "field" },
        h("span", null,
          "Private MCP servers on your network (one ",
          h("code", null, "host:port"),
          " per line; blank = public MCP servers only)"),
        h("textarea", { attrs: { id: "set-private-mcp-hosts", rows: "3", placeholder: "192.168.1.20:10500\ncad-ws.lan:8080" } }),
        h("em", { class: "state" },
          "Custom MCP connections normally reach public https:// servers only. A server listed here may also be added by its private LAN address, over http:// or https://. Only private addresses (10.x, 172.16–31.x, 192.168.x, fc00::/7) on exactly that port are allowed; loopback and cloud metadata never are. Anyone who can add a custom MCP can then use these servers, so list only servers that require their own authentication or that you trust every channel to reach.")),
      h("label", { class: "toggle" },
        h("input", { attrs: { type: "checkbox", id: "set-container-egress-bridge" } }),
        " ",
        h("strong", null, "Legacy open network (no egress proxy)."),
        " Off (the default): every channel container runs with no network of its own and reaches the internet only through the gateway's egress proxy, which enforces each channel's Allow network switch, blocks private and metadata addresses, and swaps placeholder credentials for real secrets only on their declared hosts. On: containers use the open bridge network and receive raw secret values, as before this release. Changing it recreates containers at their next turn."),
      h("label", { class: "toggle" },
        h("input", { attrs: { type: "checkbox", id: "set-container-egress-strict" } }),
        " ",
        h("strong", null, "Withhold automatically readable variables."),
        " On (the default for new installs): variables without a proxy rule are withheld from containers unless explicitly made readable. For an HTTPS token, set its allowed servers so programs receive a protected stand-in. If a CLI or another program needs the real value, choose Make readable for that variable with the required confirmation; the next run receives its raw value even with this switch on. Off: variables without a proxy rule are injected raw and listed as unprotected."),
      h("label", { class: "field" },
        h("span", null, "Claude token for container runs ", h("em", { class: "state", attrs: { id: "container-token-state" } })),
        h("input", { attrs: { id: "set-container-claude-token", type: "password", placeholder: "leave blank to keep current", autocomplete: "new-password" } }),
        h("div", { class: "tok-foot" },
          h("button", { class: "clear-tok", attrs: { type: "button", id: "clear-container-claude-token" } }, "clear")),
        h("em", { class: "state" },
          "How to get it: run ",
          h("code", null, "claude setup-token"),
          " on the gateway host and paste the token here. A container has no host ",
          h("code", null, "~/.claude"),
          " to borrow, so without this a container run fails closed instead of sharing the operator's own login.")),
      h("em", { class: "state", attrs: { id: "container-runtime-health" } }, "Checking…")),
    h("details", { class: "setcard danger", dataset: { setkey: "restart reset daemon" } },
      h("summary", null,
        h("h4", null, "Danger zone"),
        h("span", { class: "setcard-hint" }, "Reset channel access or restart the daemon")),
      h("div", { class: "dz-row" },
        h("span", { class: "t" },
          "Reset all channels to the gateway’s agent defaults",
          h("small", null,
            "Clears every channel's engine, model and effort overrides, and optionally the per-thread ",
            h("code", null, "/model"),
            " pins that would otherwise survive it. Access, tools, tokens and DM templates stay unchanged. Existing threads keep their current engine session; new threads inherit these defaults. Can't be undone.")),
        h("button", { class: "dz-btn", attrs: { type: "button", id: "reset-channel-runtime" } }, "Reset all…"),
        h("span", { class: "saved", attrs: { id: "reset-channel-runtime-saved" } })),
      h("div", { class: "dz-row" },
        h("span", { class: "t" },
          "Reset every channel's access to default",
          h("small", null,
            "Resets who-can-use (→ default) and who-can-manage (→ org admins only) on every channel, and clears named-member & manager lists. Profiles, skills, connectors and tokens are left untouched. Can't be undone.")),
        h("button", { class: "dz-btn", attrs: { type: "button", id: "reset-access" } }, "Reset all…"),
        h("span", { class: "saved", attrs: { id: "reset-access-saved" } })),
      h("div", { class: "dz-row" },
        h("span", { class: "t" },
          "Restart daemon",
          h("small", null, "Choose to wait for ongoing work or force a restart and interrupt active turns and jobs.")),
        h("button", { class: "dz-btn", attrs: { type: "button", id: "restart-daemon" } }, "Restart…")),
      h("div", { class: "dz-foot" }, h("span", { class: "saved", attrs: { id: "daemon-msg" } }))));

  const $ = <T extends Element = HTMLInputElement>(id: string) => byId<T>(element, id);
  const publicUrl = $("set-public-url"), appleIds = $("set-apple-app-ids"), trustProxy = $<HTMLSelectElement>("set-trust-proxy");
  const cli = $<HTMLSelectElement>("set-container-cli"), image = $("set-container-image"), idle = $("set-container-idle");
  const maxRunning = $("set-container-max"), pids = $("set-container-pids"), memory = $("set-container-memory"), cpus = $("set-container-cpus");
  const fullHome = $("set-container-full-access-home"), fsRoots = $<HTMLTextAreaElement>("set-fs-roots");
  const privateMcp = $<HTMLTextAreaElement>("set-private-mcp-hosts"), bridge = $("set-container-egress-bridge"), strict = $("set-container-egress-strict");
  const tokenStateEl = $<HTMLElement>("container-token-state"), tokenClear = $<HTMLButtonElement>("clear-container-claude-token");
  const health = $<HTMLElement>("container-runtime-health");
  // Write-only: has and last four here, the value on demand behind the shell's re-check.
  const token = secretField($("set-container-claude-token"), ctx);
  clearToggle(tokenClear, ctx.markDirty);

  async function loadHealth() {
    try {
      const answer = await ctx.api.get<Settings>("/api/health");
      health.textContent = containerRuntimeText(answer?.containerRuntime);
    } catch {
      health.textContent = containerRuntimeText(null);
    }
  }

  // Two scopes, because clearing channel settings alone only changes what NEW threads inherit: a
  // thread pinned by hand (/model → "just this thread", or a harness directive) keeps its own
  // harness and model until that per-thread pin is cleared too.
  const runtimeSaved = $<HTMLElement>("reset-channel-runtime-saved");
  $("reset-channel-runtime").addEventListener("click", async () => {
    const choice = await ctx.confirm({
      title: "Reset every channel to gateway defaults?",
      body: "Every channel's engine, model and effort overrides will be cleared. \"Channels only\" changes what new threads inherit; threads that were pinned by hand (/model → just this thread) keep their pinned harness and model. \"Channels + threads\" also clears those per-thread engine, model and effort pins — existing threads still keep the engine that owns their live session. Access, tools, tokens and DM templates stay unchanged. Save any changed gateway defaults first. This can't be undone.",
      confirmLabel: "Channels only",
      alternativeLabel: "Channels + threads",
      danger: true,
      alternativeDanger: true,
    });
    if (!choice) return;
    const includeThreads = choice === "alternative";
    runtimeSaved.textContent = "resetting…";
    try {
      const r = await ctx.api.post<Settings>("/api/channels/reset-runtime", { includeThreads });
      const threadNote = includeThreads ? ` and ${r.threads} thread pin(s)` : "";
      runtimeSaved.textContent = `✓ reset ${r.count} channel(s)${threadNote}`;
      await ctx.host.conversationsChanged?.();
      await ctx.info({
        title: "Channel runtime reset",
        body: `Reset ${r.count} channel(s)${threadNote} to the gateway engine and model defaults.`
          + (includeThreads ? "" : " Threads pinned with /model keep their own harness and model — re-run this and pick \"Channels + threads\" to clear those too."),
      });
      setTimeout(() => (runtimeSaved.textContent = ""), 6000);
    } catch (error) {
      runtimeSaved.textContent = "✗ " + (error as Error).message;
    }
  });

  const accessSaved = $<HTMLElement>("reset-access-saved");
  $("reset-access").addEventListener("click", async () => {
    const ok = await ctx.confirm({
      title: "Reset access on every channel?",
      body: "Who-can-use resets to the org default access policy; who-can-manage resets to org admins only; named-member & manager lists are cleared. Capability profiles, skills, connectors and tokens are left untouched. This can't be undone.",
      confirmLabel: "Reset all",
      danger: true,
    });
    if (!ok) return;
    accessSaved.textContent = "resetting…";
    try {
      const r = await ctx.api.post<Settings>("/api/channels/reset-access", {});
      accessSaved.textContent = `✓ reset ${r.count} channel(s)`;
      await ctx.host.conversationsChanged?.();
      // A completion confirmation the admin can't miss (the inline note is small and clears itself).
      await ctx.info({ title: "Access reset", body: `Reset access on ${r.count} channel(s).` });
      setTimeout(() => (accessSaved.textContent = ""), 4000);
    } catch (error) {
      accessSaved.textContent = "✗ " + (error as Error).message;
    }
  });

  const daemonMsg = $<HTMLElement>("daemon-msg");
  $("restart-daemon").addEventListener("click", () => {
    void restartDaemon({ api: ctx.api, confirm: ctx.confirm, say: text => { daemonMsg.textContent = text; }, reload: () => window.location.reload() });
  });

  return {
    sec: "system",
    element,
    loadHealth,
    paint(s) {
      publicUrl.value = s.publicUrl || "";
      appleIds.value = s.appleAppIds || "";
      trustProxy.value = s.trustProxy || "";
      cli.value = s.containerCli || "auto";
      image.value = s.containerImage || "";
      idle.value = String(s.containerIdleMinutes ?? 10);
      maxRunning.value = String(s.containerMaxRunning ?? 8);
      pids.value = String(s.containerPidsLimit ?? 4096);
      memory.value = s.containerMemory || "";
      cpus.value = s.containerCpus || "";
      fullHome.checked = s.containerFullAccessHome === true;
      fsRoots.value = Array.isArray(s.fsRoots) ? s.fsRoots.join("\n") : "";
      privateMcp.value = Array.isArray(s.privateMcpHosts) ? s.privateMcpHosts.join("\n") : "";
      bridge.checked = s.containerEgressMode === "bridge";
      strict.checked = s.containerEgressSecretsStrict === true;
      tokenStateEl.textContent = tokenState(s.hasContainerClaudeOauthToken, s.containerClaudeOauthTokenLast4);
      token.set({ has: Boolean(s.hasContainerClaudeOauthToken), last4: s.containerClaudeOauthTokenLast4 || "", fetch: ctx.reveal("containerClaudeOauthToken") });
    },
    read(): Form {
      const typed = token.value();
      return {
        publicUrl: publicUrl.value,
        appleAppIds: appleIds.value,
        trustProxy: trustProxy.value,
        containerCli: cli.value,
        containerImage: image.value,
        containerIdleMinutes: Number(idle.value) || undefined,
        containerMaxRunning: Number(maxRunning.value) || undefined,
        containerPidsLimit: Number(pids.value) || undefined,
        containerMemory: memory.value,
        containerCpus: cpus.value,
        containerFullAccessHome: fullHome.checked,
        fsRoots: lines(fsRoots.value),
        privateMcpHosts: lines(privateMcp.value),
        containerEgressMode: bridge.checked ? "bridge" : "proxy",
        containerEgressSecretsStrict: strict.checked,
        ...(typed ? { containerClaudeOauthToken: typed } : {}),
        ...(isArmed(tokenClear) ? { clearContainerClaudeOauthToken: true } : {}),
      };
    },
  };
}

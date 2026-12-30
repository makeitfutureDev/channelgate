// Generated from ui/admin-pages/channels/channel-editor.ts by npm run build:ui.
// One channel's editor: Access, MCP Connections, Cloud MCP, Environment tokens, Skills, Runtime,
// Instructions and Memory. A port of renderChannelDetail and the #channel-card template of the
// legacy admin shell (public/app.js, public/index.html), with the same requests and bodies.
//
// The tabs are view toggles: every Access, Connections, Cloud MCP, Skills and Runtime control stays
// in the card so the one save bar persists them (a full PUT /api/channels/:id/meta). The secrets
// (environment variables, custom MCP servers, email accounts), the VPN switch and the licenses card
// save through their own requests and never mark the card dirty; a stored token is never shown,
// only its last four characters, and a write-only value is never part of the card's Save unless
// one was typed. Instructions and Memory load when their tab opens and keep their own Save.
import { h } from "../../kit/dom.js";
import { patch } from "../../kit/patch.js";
import { mountComposioInventory } from "../../views/composio-inventory.js";
import { mountCustomMcpEditor, readCustomMcps } from "../../views/custom-mcp-editor.js";
import { mountEmailAccountEditor, readEmailAccounts } from "../../views/email-account-editor.js";
import { mountSecretEditor, readSecretVars, secretCount } from "../../views/secret-editor.js";
import { pickerChange, pickerState, skillAssignmentPicker } from "../../views/skill-assignment-picker.js";
import { tokenField } from "../../views/token-field.js";
import { driveSync, extraFolders, instructionsPane, memoryPane, vpnControls } from "./channel-panes.js";
import { ACCESS_HELP, accessPolicy, channelGuestAcceptedIds, channelGuestItems, channelGuestLoadingText, channelGuestSavePatch, isProfile, loadChannelGuestRoster, managementPolicy, MODE_PREVIEW_FLAGS, PROFILE_HELP, readSkillTemplates, reconcileChannelMeta, withoutLinkedFields, } from "./detail-model.js";
import { capCard, checkboxList, errorText, explicitCheckedValues, fillSkillTemplateSelect, layerOptions, layerViews, mcpBox, SELF_SAVING_CONTROLS, savebar, showBudgetStatus, toggleRow, wireChecksTools, } from "./editor.js";
import { AGENT_DESCRIPTION, AGENT_EXAMPLES, AGENT_HIDDEN, agentProfileOf, archivedNote, capKey, capLabel, conversationKindLabel, exampleLines, profileOf } from "./model.js";
const TABS = [
    ["access", "Access"], ["connections", "MCP Connections"], ["mcps", "Cloud MCP"], ["environment", "Environment tokens"],
    ["skills", "Skills"], ["runtime", "Runtime"], ["instructions", "Instructions"], ["memory", "Memory"],
];
// Panes a linked folder setup owns: their controls follow the source conversation.
const LINKED_PANES = ["access", "connections", "mcps", "environment", "skills"];
const LINKED_CONTROLS = [".ch-memory", ".ch-syncdrive", ".ch-synctest", ".ch-profile", ".ch-network", ".ch-admin", ".ch-bash", ".ch-auto", ".ch-clean", ".ch-skillswap"];
// The settings layer's keys this editor draws from (src/gateway/settings/).
const POSTURE_MODE = "posture.mode", SKILL_SWAP = "posture.skillSwap", APPROVED_HARNESSES = "policy.approvedHarnesses";
const RUNTIME_HARNESS = "runtime.harness", RUNTIME_LICENSE = "runtime.license";
const WORK_DIR = "workspace.workDir", EXTRA_FOLDERS = "workspace.extraFolders", DRIVE_FOLDER = "workspace.driveFolder";
const field = (label, ...children) => h("label", { class: "field" }, h("span", null, label), ...children);
const stateLine = (className, text = "") => h("em", { class: `state ${className}` }, text);
export function renderChannelEditor(context, ch, rerender) {
    const { api, host, copy } = context;
    const meta = ch.meta || { allowedUsers: [], allowedMcps: [], skills: [], adminMode: false };
    const link = (meta.workspaceLink ?? null);
    const channelPath = (rest) => `/api/channels/${encodeURIComponent(ch.channelId)}/${rest}`;
    const userName = (id) => host.userName?.(id) ?? "";
    context.dirty.clean();
    // ── Header ───────────────────────────────────────────────────────────────────────────────────
    const modePill = h("span", { class: "pill ch-mode cap-pill" });
    const paintModePill = (live) => {
        modePill.textContent = meta.archived ? "Archived" : capLabel(live);
        modePill.dataset.cap = capKey(live);
    };
    const head = h("div", { class: "dhead" }, h("h2", { class: "ch-name" }, context.channelName(ch)), modePill, h("span", { class: "pill ch-type" }, `${ch.type}${conversationKindLabel(ch.type) ? ` (${conversationKindLabel(ch.type)})` : ""}${ch.isDM ? " · DM" : ""}${meta.archived ? ` · ${archivedNote(meta)}` : ""}`), h("span", { class: "stats" }, h("code", { class: "ch-slug mono" }, ch.slug || ""), " ", h("code", { class: "ch-id mono" }, ch.channelId || "")));
    const tabs = TABS.map(([pane, label], index) => h("button", { class: ["subtab", index === 0 && "active"], attrs: { type: "button" }, dataset: { pane } }, label));
    const bar = savebar(context, "save-channel");
    // ── Access ───────────────────────────────────────────────────────────────────────────────────
    const caps = [
        capCard("read", "Read-only", "Reads files. Changes need approval."),
        capCard("worker", "Worker", "Runs commands and edits files in this channel’s folder only."),
        capCard("admin", "Admin", "Full tools for admins; project access for members. Admin-only host-home access can be enabled in Settings.", true),
    ];
    const auto = h("input", { class: "ch-auto", attrs: { type: "checkbox" } });
    const clean = h("input", { class: "ch-clean", attrs: { type: "checkbox" } });
    const profile = h("select", { class: "ch-profile", attrs: { hidden: true }, aria: { hidden: true } }, h("option", { attrs: { value: "read" } }, "Read-only"), h("option", { attrs: { value: "worker" } }, "Worker"), h("option", { attrs: { value: "admin" } }, "Admin"));
    const profileHelp = stateLine("ch-profile-help");
    const admin = h("input", { class: "ch-admin", attrs: { type: "checkbox", hidden: true } });
    const bash = h("input", { class: "ch-bash", attrs: { type: "checkbox", hidden: true } });
    const access = h("select", { class: "ch-access" }, h("option", { attrs: { value: "approved" } }, "Approved members"), h("option", { attrs: { value: "admins" } }, "Admins only"), h("option", { attrs: { value: "none" } }, "Locked (only the members you name)"));
    const accessHelp = stateLine("ch-access-help");
    const manage = h("select", { class: "ch-manage" }, h("option", { attrs: { value: "admins" } }, "Org admins only"), h("option", { attrs: { value: "members" } }, "Channel members"), h("option", { attrs: { value: "custom" } }, "Named managers"));
    const manageHelp = stateLine("ch-manage-help");
    const network = h("input", { class: "ch-network", attrs: { type: "checkbox" } });
    const vpn = vpnControls(api, ch.channelId);
    const usersBox = h("div", { class: "ch-users checks empty", dataset: { kind: "u", ready: "", changed: "" } });
    const platformName = String(ch.platformLabel || "");
    usersBox.textContent = channelGuestLoadingText(platformName);
    const usersNotes = h("p", { class: "state ch-users-notes", attrs: { role: "status", hidden: true } });
    const approvedBox = h("div", { class: "ch-approved" });
    const accessPane = h("div", { class: "subpane active", dataset: { pane: "access" } }, h("div", { class: "mode-layout" }, h("div", null, h("p", { class: "fldlab" }, "Mode"), h("div", { class: "cap-cards ch-capcards" }, caps)), h("div", { class: "mode-options" }, h("p", { class: "fldlab" }, "Special modes"), toggleRow(auto, "Auto", "Automatically approve tool requests for all members. Enables Worker when Read-only is selected."), toggleRow(clean, "Clean", "Bare model without skills or connectors. In Admin mode, applies to non-admins."))), profile, profileHelp, admin, bash, h("div", { class: "grid grid-2" }, field("Who can use it here", access, accessHelp), field("Who can manage this channel", manage, manageHelp)), toggleRow(network, "Network", copy.networkNote, "ch-network-wrap"), vpn.element, h("p", { class: "fldlab ch-section" }, "Named members"), usersBox, stateLine("ch-users-help", `Only current human members of this ${platformName ? `${platformName} ` : ""}conversation are shown. A ticked admin or approved user can use the bot here whatever the setting above; someone who is not an approved user cannot be named. A person named before that rule stays listed, admitted nowhere, until you untick them: leave them ticked only if this conversation should admit them once an admin approves them as a user.`), usersNotes, approvedBox);
    // ── MCP Connections ──────────────────────────────────────────────────────────────────────────
    const inventory = h("div", { class: "setcard ch-composio-inventory" });
    const composioLabel = h("input", { class: "ch-composio-label tok-label", attrs: { type: "text", placeholder: "owner — whose account? (label, optional)", autocomplete: "off" } });
    composioLabel.value = String(meta.composioTokenLabel || "");
    const reveal = (fieldName) => (host.revealChannelSecret ? { reveal: () => host.revealChannelSecret(fieldName, String(ch.slug || "")) } : {});
    const composio = tokenField({
        className: "ch-composio", placeholder: "leave blank to keep / use org shared default",
        has: Boolean(meta.hasComposioToken), last4: String(meta.composioTokenLast4 || ""), ...reveal("composioToken"),
    });
    const sdkMode = (host.composioMode?.() ?? "personal") === "sdk";
    const composioState = stateLine("ch-composio-state", sdkMode
        ? (meta.hasComposioToken ? "saved · inactive in SDK mode" : "inactive in SDK mode")
        : (meta.hasComposioToken ? "" : "no token (no shared composio-agent here)"));
    const makeUrl = h("input", { class: "ch-make-toolbox-url", attrs: { type: "url", placeholder: "https://eu1.make.com/mcp/server/…", autocomplete: "off" } });
    const makeKeyHost = h("span", { class: "ch-make-toolbox-key-field" });
    const makeState = stateLine("ch-make-toolbox-state");
    const makeTest = h("button", { class: "ghost ch-make-toolbox-test", attrs: { type: "button" } }, "Test connection");
    const makeClear = h("button", { class: "ghost ch-make-toolbox-clear", attrs: { type: "button" } }, "Clear");
    const mcpCount = stateLine("cmcp-state"), emailCount = stateLine("emac-state"), secretState = stateLine("secret-state");
    const customMcpHost = h("div", { class: "ch-custom-mcps" });
    const emailHost = h("div", { class: "ch-email-accounts" });
    const connectionsPane = h("div", { class: "subpane", dataset: { pane: "connections" } }, inventory, h("p", { class: "hint" }, "Shared accounts for this conversation. Each person's personal accounts are listed on their user page. Save key changes before refreshing. Clean mode can omit connections during a run."), h("div", { class: "tok-fields" }, h("label", { class: "field" }, h("span", null, "Shared Composio token (", h("code", null, "composio"), "; personal ", h("code", null, "composio-user"), " stays available)"), composioLabel, composio.element, composioState)), h("div", { class: "setcard make-toolbox-card" }, h("h4", null, "Make MCP toolbox ", makeState), h("p", { class: "desc" }, "One Make toolbox for this conversation. The key is sent as an Authorization Bearer header and never added to the URL."), field("Toolbox server URL", makeUrl), field("Toolbox key", makeKeyHost), h("div", { class: "card-foot" }, makeTest, makeClear)), h("div", { class: "setcard custom-mcp-card" }, h("h4", null, "Custom MCP servers ", mcpCount), h("p", { class: "desc" }, "Remote MCP servers every run in this conversation receives, each as ", h("code", null, "custom-<name>"), ", authenticated with a Bearer token, a Composio consumer key, or custom headers and query parameters. HTTPS only, public addresses only. The gateway connects on the agent's behalf, so credentials never enter the conversation's container. Saved and removed immediately; write-only — stored credential values are never shown again."), customMcpHost), h("div", { class: "setcard email-account-card" }, h("h4", null, "Email accounts ", emailCount), h("p", { class: "desc" }, "Mailboxes every run in this conversation can read, organize and send from through the agent's ", h("code", null, "email_*"), " tools (IMAP for reading, SMTP for sending). Enter the account once: both servers are logged in to before it is saved, and the mail clients run in the gateway, so a password never enters the conversation's container. Write-only — a stored password is never shown again. Personal mailboxes belong under the person's own settings, not here."), emailHost));
    // ── Cloud MCP ────────────────────────────────────────────────────────────────────────────────
    const mcpsCount = h("span", { class: "checks-count ch-mcps-count" });
    const mcpsFilter = h("input", { class: "checks-filter ch-mcps-filter", attrs: { type: "search", placeholder: "Filter servers…", autocomplete: "off" } });
    const mcpsBox = h("div", { class: "ch-mcps checks" });
    const mcpsPane = h("div", { class: "subpane", dataset: { pane: "mcps" } }, h("div", { class: "col tools-col" }, h("div", { class: "checks-head" }, h("h4", null, "Cloud MCP"), mcpsCount), mcpsFilter, mcpsBox));
    // ── Environment tokens ───────────────────────────────────────────────────────────────────────
    const envHost = h("div", { class: "ch-env-editor" });
    const environmentPane = h("div", { class: "subpane", dataset: { pane: "environment" } }, h("div", { class: "setcard channel-env-card" }, h("h4", null, "Environment variables ", secretState), h("p", { class: "desc" }, "Variables passed to every run in this conversation — this channel's own CLI logins (e.g. ", h("code", null, "SUPABASE_ACCESS_TOKEN"), `), separate from every other channel's. ${copy.environmentNote}`), envHost));
    // ── Skills ───────────────────────────────────────────────────────────────────────────────────
    const templateSelect = h("select", { class: "ch-skill-template", attrs: { disabled: true } }, h("option", { attrs: { value: "" } }, "none"));
    const templateState = stateLine("ch-skill-template-state");
    const skillsBox = h("div", { class: "ch-skills" }, "Loading skill assignments…");
    const orgGrants = h("a", { class: "ch-org-grants", attrs: { href: "/skills#organization" } }, "Organization grants");
    const skillsPane = h("div", { class: "subpane", dataset: { pane: "skills" } }, h("div", { class: "col tools-col" }, h("label", { class: "field" }, h("span", null, "Skill template · Enterprise ", h("em", { class: "state" }, "· included skills follow the template; additional skills stay with this conversation")), templateSelect, templateState), skillsBox, orgGrants));
    // ── Runtime ──────────────────────────────────────────────────────────────────────────────────
    const licensesAll = h("a", { class: "ch-licenses-all", attrs: { href: "#set-engine-licenses" } }, "Settings → Engine licenses");
    const licensesEnterprise = h("p", { class: "hint ch-licenses-enterprise", attrs: { hidden: true } }, "Adding a license limited to one channel needs an active Enterprise license. Existing ones stay listed and can be removed.");
    const licensesRoot = h("div", { class: "ch-licenses" });
    const harnessRestrict = h("input", { class: "ch-harness-restrict", attrs: { type: "checkbox" } });
    const harnessOptions = h("div", { class: "ch-harness-options checks lic-lock" });
    const harnessHelp = h("p", { class: "hint ch-harness-help" }, "Loading license…");
    const harnessPolicy = h("fieldset", { class: "ch-harness-policy", attrs: { disabled: true } }, h("legend", null, "Approved harnesses · Enterprise"), h("label", null, harnessRestrict, " Lock this channel to selected harnesses or licenses"), harnessOptions, harnessHelp);
    const spendingLimit = h("input", { class: "ch-monthly-spending-limit", attrs: { type: "number", min: "0.01", step: "any", placeholder: "Unlimited" } });
    const budgetStatus = h("em", { class: "state ch-budget-status", attrs: { role: "status" } });
    const harness = h("select", { class: "ch-engine" }, h("option", { attrs: { value: "" } }, "Default (global setting)"));
    const modelSelect = h("select", { class: "ch-model" });
    const effortLabel = h("span", { class: "ch-effort-label" }, "Effort");
    const effortSelect = h("select", { class: "ch-effort" }, [["", "default"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"]].map(([value, label]) => h("option", { attrs: { value } }, label)));
    const skillSwap = h("input", { class: "ch-skillswap", attrs: { type: "checkbox" } });
    const workdir = h("input", { class: "ch-workdir", attrs: { type: "text", placeholder: "Default gateway folder" } });
    const browse = h("button", { class: "ch-browse ghost", attrs: { type: "button" } }, "Browse…");
    const workdirReset = h("button", { class: "ch-workdir-reset ghost", attrs: { type: "button", title: "Use this conversation's default gateway folder after saving" } }, "Reset to default");
    const markDirty = () => bar.dirty();
    const folders = extraFolders(context, Array.isArray(meta.extraFolders) ? meta.extraFolders : [], markDirty);
    const drive = driveSync(context, ch.channelId, () => String(meta.syncDriveFolder || ""));
    const memoryToggle = h("input", { class: "ch-memory", attrs: { type: "checkbox" } });
    // The agent directory profile: drawn once the settings layer shows its three settings here (a
    // gateway that sends none keeps the card hidden and the save without it).
    const agentDescription = h("textarea", { class: "ch-agent-description", attrs: { rows: 3, maxlength: "600", placeholder: "What this channel's agent is for, in a sentence or two" } });
    const agentExamples = h("textarea", { class: "ch-agent-examples", attrs: { rows: 4, placeholder: "One example task per line" } });
    const agentHidden = h("input", { class: "ch-agent-hidden", attrs: { type: "checkbox" } });
    const agentProfile = h("div", { class: "setcard ch-agent-profile", attrs: { hidden: true } }, h("h4", null, "Agent directory"), h("p", { class: "desc" }, "How other conversations' agents find this channel's agent when they look for a specialist (", h("code", null, "search_agents"), "). Save to apply."), field("Description (at most 600 characters)", agentDescription), field("Example tasks (one per line, at most 6, each at most 160 characters)", agentExamples), toggleRow(agentHidden, "Hidden from the agent directory", "Keep this channel's agent out of agent discovery. It does not change who may use the channel."));
    const paintAgentProfile = (profile) => {
        agentDescription.value = profile.description;
        agentExamples.value = profile.examples.join("\n");
        agentHidden.checked = profile.hidden;
    };
    const runtimePane = h("div", { class: "subpane", dataset: { pane: "runtime" } }, h("div", { class: "setcard ch-licenses-card" }, h("h4", null, "Licenses for this channel · Enterprise"), h("p", { class: "desc" }, "Accounts only this channel runs on: a Claude or Codex engine license limited to this channel (a ChatGPT or Claude sign-in, an API key, or a provider such as Bedrock, Vertex AI or Azure). It is offered in this channel's harness picker and nowhere else. All licenses are managed under ", licensesAll, "."), licensesEnterprise, licensesRoot), harnessPolicy, h("label", { class: "field" }, h("span", null, "Monthly spending limit (USD) · Enterprise"), spendingLimit, budgetStatus, h("em", { class: "state" }, "Recorded gateway usage per UTC month. Blank clears the limit. In-flight runs may exceed it; unpriced usage blocks new runs while a limit is configured. External service charges are excluded.")), h("div", { class: "grid grid-2" }, h("label", { class: "field ch-engine-field" }, h("span", null, "Harness (which CLI drives this channel)"), harness), field("Model", modelSelect), h("label", { class: "field" }, effortLabel, effortSelect)), toggleRow(skillSwap, "Allow skill engine and model swapping · Enterprise", ["A skill that declares a preferred model (its SKILL.md ", h("code", null, "model:"), " field) switches the turn to it when the skill is used: the same session continues on that model, and a skill preferring the other engine is delegated to a background agent there. A person's /model pin always wins."]), h("label", { class: "field" }, h("span", null, "Working folder (blank = default gateway folder)"), h("div", { class: "row" }, workdir, browse, workdirReset), h("span", { class: "hint" }, "Save to apply a folder change. Existing files stay in their current folders.")), h("div", { class: "field ch-extrafolders-field" }, h("span", null, "Additional folders (mounted into the container at the same path, beside the working folder)"), folders.list, h("div", { class: "row" }, folders.add), h("span", { class: "hint" }, "Share one host folder with several conversations while each keeps its own working folder. Each entry must be an existing directory inside the allowed root, outside the gateway's own trees (runtime root, SSH and engine logins, container storage), and must not overlap the working folder or another entry. Another conversation's folder is allowed: everyone in this channel then sees that conversation's files, instructions and memory. Read-only entries refuse writes. Save to apply; the next message recreates the container.")), h("label", { class: "field" }, h("span", null, "Google Drive sync folder (blank = off — 2-way synced with the whole working folder, minus agent instructions, memory and secrets; exclude more in ", h("code", null, ".driveignore"), "; set up the service account under Settings → Google Drive sync)"), drive.row, drive.result), agentProfile, h("div", { class: "ch-toggles" }, h("label", { class: "toggle" }, memoryToggle, " Folder memory — uncapped ", h("code", null, "MEMORY.md"), " + ", h("code", null, "memory/"), " topic files, with compact catalog injection and on-demand FTS retrieval (overrides the global default)")));
    const instructions = instructionsPane(context, ch.channelId);
    const memory = memoryPane(api, ch.channelId);
    const panes = [accessPane, connectionsPane, mcpsPane, environmentPane, skillsPane, runtimePane, instructions.pane, memory.pane];
    const card = h("div", { class: "card detail-card conv-detail" }, head, h("div", { class: "subtabs" }, tabs), panes, bar.element);
    // ── Dirty tracking ───────────────────────────────────────────────────────────────────────────
    // Exempt: the two file editors, the save bar, the checklist filters, the skill picker's filters
    // and the self-saving controls.
    const exempt = `[data-pane="instructions"], [data-pane="memory"], .detail-savebar, .checks-filter, .skill-assignment-filters, ${SELF_SAVING_CONTROLS}`;
    const onEdit = (event) => { if (!event.target?.closest?.(exempt))
        markDirty(); };
    card.addEventListener("input", onEdit);
    card.addEventListener("change", onEdit);
    // ── Named members: the conversation's live roster only ───────────────────────────────────────
    // Never the organization's directory: a failed roster read keeps the saved grants and exposes
    // nobody, and an unrelated save cannot clear the list.
    usersBox.addEventListener("change", () => { usersBox.dataset.changed = "1"; });
    let rosterMembers = [];
    const allowedUsers = (Array.isArray(meta.allowedUsers) ? meta.allowedUsers : []).map(String);
    loadChannelGuestRoster(api, ch.channelId, allowedUsers).then(({ items, members, notes }) => {
        if (!usersBox.isConnected)
            return;
        rosterMembers = members;
        checkboxList(usersBox, items, allowedUsers);
        // A partial roster says so instead of silently omitting people.
        usersNotes.textContent = notes.join(" ");
        usersNotes.hidden = !notes.length;
        usersBox.dataset.ready = "1";
    }).catch(error => {
        if (!usersBox.isConnected)
            return;
        usersBox.classList.add("empty");
        usersBox.textContent = `Member list unavailable — the saved named members are preserved. ${errorText(error)}`;
        usersBox.dataset.ready = "";
    });
    // ── Cloud MCP and skills ─────────────────────────────────────────────────────────────────────
    const mcps = mcpBox(api, mcpsBox, mcpsCount, {
        connections: meta.allowedMcps ?? [],
        "codex-channel": meta.allowedChannelCodexMcps ?? [],
    });
    wireChecksTools(mcpsBox, mcpsFilter, mcpsCount);
    // Read the assignments when the conversation opens (edits made in Skills included). A failed
    // read never clears saved grants on Save.
    let picker = null;
    // The kit's morphing render keeps the search box's focus and caret, an open skill's details and
    // the two lists' scroll positions across a repaint.
    const paintPicker = () => {
        if (!picker)
            return;
        patch(skillsBox, skillAssignmentPicker(picker.config, picker.state));
        if (link)
            for (const input of skillsBox.querySelectorAll("input,button,select"))
                input.disabled = true;
    };
    Promise.all([api.get("/api/skills/catalog?deleted=1"), api.get("/api/skills/overview")]).then(([catalog, overview]) => {
        if (!skillsBox.isConnected)
            return;
        context.setSkillTemplates(readSkillTemplates(overview));
        fillSkillTemplateSelect(templateSelect, context.skillTemplates(), String(meta.skillTemplate || ""), templateState);
        const skills = Array.isArray(catalog.skills) ? catalog.skills : [];
        const inherited = () => {
            const template = context.skillTemplates().find(t => t.slug === templateSelect.value);
            const section = skills.filter(s => s.channelScope === (link?.channelId || ch.channelId) && !s.deleted && s.visibility !== "personal").map(s => s.slug);
            return [
                { id: "organization", label: "Organization skills", slugs: overview.orgSkills || [], note: "Managed organization-wide." },
                { id: "template", label: "Template skills", slugs: template?.resolved || [], note: template ? `Included by ${template.name}. Edit the template in Skills → Templates.` : "Choose a template above to include its skills." },
                ...(section.length ? [{ id: "section", label: "Conversation skills", slugs: section, note: "Included from this conversation’s repository section." }] : []),
            ];
        };
        picker = {
            config: { skills, sources: Array.isArray(catalog.sources) ? catalog.sources : [], inherited: inherited(), actions: { query: "picker-query", source: "picker-source", add: "picker-add", remove: "picker-remove" } },
            state: pickerState(meta.skills ?? []),
        };
        paintPicker();
        templateSelect.disabled = Boolean(link);
        templateSelect.addEventListener("change", () => { if (picker) {
            picker.config = { ...picker.config, inherited: inherited() };
            paintPicker();
        } });
    }).catch(error => {
        if (!skillsBox.isConnected)
            return;
        skillsBox.textContent = `Skill assignments unavailable. Saved skills and template will be preserved. Reopen this conversation to retry. ${errorText(error)}`;
    });
    // The picker's own controls: search and source filter (no change to the grants), Add and Remove.
    skillsBox.addEventListener("input", event => {
        const target = event.target;
        if (!picker || !target.matches("[data-picker-query]"))
            return;
        picker.state = { ...picker.state, query: target.value };
        paintPicker();
    });
    skillsBox.addEventListener("change", event => {
        const target = event.target;
        if (!picker || !target.matches("[data-picker-source]"))
            return;
        picker.state = { ...picker.state, source: target.value };
        paintPicker();
    });
    skillsBox.addEventListener("click", event => {
        const button = event.target?.closest("button[data-slug][data-action]");
        if (!picker || !button || !skillsBox.contains(button))
            return;
        const op = button.dataset.action === "picker-add" ? "add" : button.dataset.action === "picker-remove" ? "remove" : null;
        const slug = button.dataset.slug ?? "";
        const change = op ? pickerChange(picker.config, picker.state, op, slug) : null;
        if (!change)
            return;
        picker.state = { ...picker.state, ...change };
        markDirty();
        paintPicker();
        // The clicked button moves between lists: keep keyboard focus on that skill's new action.
        [...skillsBox.querySelectorAll("button[data-slug][data-action]")].find(b => b.dataset.slug === slug)?.focus({ preventScroll: true });
    });
    // ── Mode, network and access ─────────────────────────────────────────────────────────────────
    admin.checked = Boolean(meta.adminMode);
    bash.checked = Boolean(meta.allowBash);
    auto.checked = Boolean(meta.autoMode);
    clean.checked = Boolean(meta.cleanMode);
    network.checked = Boolean(meta.allowNetwork);
    showBudgetStatus(api, budgetStatus, ch.channelId);
    const liveMeta = () => ({ adminMode: admin.checked, allowBash: bash.checked, autoMode: auto.checked, cleanMode: clean.checked, allowNetwork: network.checked });
    const applyProfile = (value) => {
        profile.value = value;
        profileHelp.textContent = PROFILE_HELP[value];
        for (const cap of caps)
            cap.classList.toggle("sel", cap.dataset.cap === value);
        const flags = MODE_PREVIEW_FLAGS[value];
        admin.checked = flags.adminMode;
        bash.checked = flags.allowBash;
        if (value === "read")
            auto.checked = false;
        paintModePill(liveMeta());
    };
    applyProfile(profileOf(meta));
    for (const cap of caps)
        cap.addEventListener("click", () => { if (isProfile(cap.dataset.cap ?? "")) {
            applyProfile(cap.dataset.cap);
            markDirty();
        } });
    // Option changes repaint the summary and keep Read-only and Auto coherent.
    for (const box of [admin, bash, auto, clean]) {
        box.addEventListener("change", () => {
            if (auto.checked && profile.value === "read")
                applyProfile("worker");
            paintModePill(liveMeta());
        });
    }
    network.addEventListener("change", () => paintModePill(liveMeta()));
    access.value = accessPolicy(meta.access);
    const paintAccess = () => { accessHelp.textContent = ACCESS_HELP[access.value] || ""; };
    paintAccess();
    access.addEventListener("change", paintAccess);
    manage.value = managementPolicy(meta.manageAccess);
    let savedManageAccess = manage.value;
    const paintManage = () => { manageHelp.textContent = copy.manageHelp[manage.value] || ""; };
    paintManage();
    manage.addEventListener("change", paintManage);
    memoryToggle.checked = meta.memory !== false; // on by default (the global default is on)
    skillSwap.checked = Boolean(meta.skillRuntimeSwap);
    workdir.value = String(meta.workDir || "");
    if (link) {
        const source = h("button", { attrs: { type: "button" } }, "Open source conversation");
        source.addEventListener("click", () => {
            const id = String(link.channelId || "");
            context.open(`${context.isDm(id) ? "dm" : "ch"}:${id}`);
        });
        for (const cap of caps) {
            cap.classList.add("cap-locked");
            cap.setAttribute("aria-disabled", "true");
        }
        for (const pane of panes.filter(pane => LINKED_PANES.includes(pane.dataset.pane ?? ""))) {
            const locked = h("fieldset", { class: "linked-lock", attrs: { disabled: true } });
            locked.append(...pane.childNodes);
            pane.append(locked);
        }
        head.after(h("p", { class: "hint" }, `Linked folder setup: ${link.name}. Skills, templates, memory, instructions, mode, network and Drive sync follow this source. Edit shared settings there; choose a separate folder to unlink. Harness and model remain independent.`, source));
        for (const selector of LINKED_CONTROLS) {
            const input = card.querySelector(selector);
            if (input) {
                input.disabled = true;
                input.title = "Edit this shared setting in the source conversation";
            }
        }
    }
    browse.addEventListener("click", () => host.pickFolder?.(workdir));
    workdirReset.addEventListener("click", () => {
        if (!workdir.value)
            return;
        workdir.value = "";
        // The same pending-edit flow as Browse: Save applies it; Discard restores the path.
        workdir.dispatchEvent(new Event("input", { bubbles: true }));
        workdir.focus();
    });
    drive.input.value = String(meta.syncDriveFolder || "");
    const approved = Array.isArray(meta.approvedTools) ? meta.approvedTools.map(String) : [];
    if (approved.length) {
        const clearLink = h("a", { class: "ch-clear-approved", attrs: { href: "#" } }, "clear");
        approvedBox.replaceChildren(`Approved forever: ${approved.join(", ")} — `, clearLink);
        clearLink.addEventListener("click", async (event) => {
            event.preventDefault();
            try {
                await api.put(channelPath("meta"), { approvedTools: [] });
                ch.meta = { ...(ch.meta || {}), approvedTools: [] };
                // A save may have read the lists again since this card painted: the repaint reads the
                // list's current row, so that row is told too.
                const row = context.channelRow(ch.channelId);
                if (row && row !== ch)
                    row.meta = { ...(row.meta || {}), approvedTools: [] };
                rerender();
            }
            catch { /* ignore */ }
        });
    }
    // ── Runtime: the lock, the default license, model and effort ─────────────────────────────────
    // The legacy channel Codex account is retired (a channel's own account is a license limited to
    // it); a channel the boot migration could not move still reads its stored switch.
    const legacyAuthSource = meta.codexAuthSource === "channel" ? "channel" : "gateway";
    spendingLimit.value = meta.monthlySpendingLimitUSD == null ? "" : String(meta.monthlySpendingLimitUSD);
    let harnessPolicyDirty = false;
    harnessRestrict.checked = Array.isArray(meta.approvedEngines);
    const codeChannel = (meta.codeChannel ?? null);
    const hereIds = [ch.channelId, codeChannel?.originChannelId].filter((id) => Boolean(id));
    const lock = host.licenseLock?.(harnessOptions, { channelIds: hereIds, policy: meta.approvedEngines }) ?? null;
    const approvedHarnesses = () => (harnessRestrict.checked ? lock?.values() ?? [] : null);
    const approvalAdmits = (engine) => host.policyAdmits?.(approvedHarnesses(), engine) ?? true;
    let runtime = null;
    const syncRuntime = () => {
        shownEngine = engine.value;
        runtime?.engineChanged();
        void mcps.show(legacyAuthSource === "channel" ? ch.channelId : "");
    };
    // The channel default: harness → license → "if it fails, also use". It offers what the channel may
    // run on now: the lock as it stands on the card, saved or not.
    const engine = host.licensePicker?.({
        harnessSelect: harness,
        engine: String(meta.engine || ""),
        pool: String(meta.licensePool || ""),
        allowPool: true,
        channelIds: hereIds,
        codexAuthSource: legacyAuthSource,
        policy: approvedHarnesses,
        defaultAllowed: () => approvalAdmits(""),
        onChange: () => syncRuntime(),
    }) ?? { value: String(meta.engine || ""), pool: String(meta.licensePool || ""), repaint() { } };
    let shownEngine = engine.value;
    const paintHarnessPolicy = () => {
        harnessOptions.hidden = !harnessRestrict.checked;
        engine.repaint();
        if (engine.value !== shownEngine)
            syncRuntime();
    };
    // The harnesses and licenses the settings layer offers here under the lock as the card shows it,
    // saved or not (the `policy.approvedHarnesses` draft): the picker withdraws what it did not list.
    // Asked once the layer answered with its choices (`layerLists`); an older gateway is not asked.
    let layerLists = false, limitAsked = 0;
    const limitToLayer = async () => {
        if (!layerLists || !engine.limit)
            return;
        const mine = ++limitAsked;
        const draft = { [APPROVED_HARNESSES]: approvedHarnesses() };
        const harnesses = await layerOptions(api, ch.channelId, RUNTIME_HARNESS, draft);
        // No list is no answer: the picker's own choices stand.
        if (mine !== limitAsked || !card.isConnected || !harnesses?.length)
            return;
        const licenseSteps = await Promise.all(harnesses.map(id => layerOptions(api, ch.channelId, RUNTIME_LICENSE, { ...draft, [RUNTIME_HARNESS]: id })));
        if (mine !== limitAsked || !card.isConnected)
            return;
        engine.limit([...harnesses.map(id => `harness:${id}`), ...licenseSteps.flatMap(values => values ?? [])]);
        if (engine.value !== shownEngine)
            syncRuntime();
    };
    // A lock edit or a license change: the picker offers what it finds itself until the layer answers again.
    const relimit = () => {
        if (!layerLists)
            return;
        limitAsked++;
        engine.limit?.(null);
        void limitToLayer();
    };
    harnessPolicy.addEventListener("change", () => { harnessPolicyDirty = true; relimit(); paintHarnessPolicy(); });
    paintHarnessPolicy();
    // What the layer says the console may change of the folders, the Drive folder and the profile:
    // a control it refuses is disabled with the layer's reason. Nothing is unlocked here: an archived
    // conversation's controls were all disabled when the card was drawn, and a linked setup's Drive
    // folder follows its source.
    const paintConfigViews = (config) => {
        const frozen = Boolean(link) || Boolean(meta.archived);
        const refuse = (controls, view) => {
            if (!view || view.editable)
                return;
            for (const control of controls) {
                if (control.localName === "input" && control.type === "text")
                    control.readOnly = true;
                else
                    control.disabled = true;
                control.title = view.reason;
            }
        };
        refuse([workdir, browse, workdirReset], config.get(WORK_DIR));
        refuse([folders.add, ...folders.list.querySelectorAll("input, button, select")], config.get(EXTRA_FOLDERS));
        const driveView = config.get(DRIVE_FOLDER);
        if (driveView && !frozen) {
            drive.input.readOnly = !driveView.editable;
            drive.input.title = driveView.editable ? "" : driveView.reason;
        }
        const profile = agentProfileOf(config);
        if (!profile)
            return;
        paintAgentProfile(profile);
        agentProfile.hidden = false;
        refuse([agentDescription], config.get(AGENT_DESCRIPTION));
        refuse([agentExamples], config.get(AGENT_EXAMPLES));
        refuse([agentHidden], config.get(AGENT_HIDDEN));
    };
    const LOCK_HELP = "Lock this channel to whole harnesses or to single licenses, then choose an approved channel default. A whole harness includes licenses added to it later. Thread pins and automatic fallback must also stay inside the approved set. Uncheck to allow everything.";
    // The Enterprise features that are not settings of the layer (the skill template, Drive sync and
    // licenses limited to this channel) read the license; skill swapping, the lock and the mode read
    // the layer's views, and fall back to the license against a gateway that sends none.
    // The work folder, the additional folders, the Drive folder and the agent profile read the
    // layer's views too, and keep today's controls against a gateway that sends none.
    const byKey = (groups) => new Map(groups.flatMap(views => [...views]));
    Promise.all([
        api.get("/api/license").catch(() => null),
        Promise.all(["posture", "policy"].map(group => layerViews(api, ch.channelId, group))).then(byKey),
        Promise.all(["workspace", "directory"].map(group => layerViews(api, ch.channelId, group))).then(byKey),
    ]).then(([license, views, config]) => {
        if (!harnessPolicy.isConnected)
            return;
        const swapView = views.get(SKILL_SWAP), policyView = views.get(APPROVED_HARNESSES), modeView = views.get(POSTURE_MODE);
        const driveView = config.get(DRIVE_FOLDER);
        if (license) {
            const entitlements = [[templateSelect, "skillTemplates"]];
            if (!driveView)
                entitlements.push([drive.input, "driveSync"]);
            if (!swapView)
                entitlements.unshift([skillSwap, "skillModelRouting"]);
            for (const [control, key] of entitlements) {
                const entitled = license.features?.[key] === true;
                control.title = entitled ? "" : "Requires Enterprise; existing configuration can be cleared";
                if (control.localName === "select")
                    for (const option of control.options)
                        option.disabled = !entitled && Boolean(option.value);
                else if (control.type === "checkbox")
                    control.disabled = !entitled && !control.checked;
                else
                    control.readOnly = !entitled && !control.value;
            }
            const addLicense = licensesRoot.querySelector(".lic-add");
            if (license.features?.channelCodexLogin !== true) {
                licensesEnterprise.hidden = false;
                if (addLicense)
                    addLicense.disabled = true;
            }
        }
        // Skill swapping: open while the layer accepts the value other than the stored one.
        if (swapView && !link && !meta.archived) {
            const open = swapView.accepts?.includes(!swapView.value) === true;
            skillSwap.disabled = !open;
            skillSwap.title = open ? "" : swapView.reason;
        }
        // The lock: open while the layer says the console may change it, else its reason.
        if (policyView) {
            harnessPolicy.disabled = !policyView.editable;
            harnessPolicy.title = policyView.editable ? "" : policyView.reason;
            harnessHelp.textContent = policyView.editable ? LOCK_HELP : policyView.reason;
        }
        else if (license) {
            harnessPolicy.disabled = license.features?.channelHarnessPolicy !== true;
            harnessHelp.textContent = harnessPolicy.disabled ? "Enterprise is required to change approvals. Any saved restriction remains enforced." : LOCK_HELP;
        }
        else {
            harnessHelp.textContent = "Could not verify Enterprise access. Reopen this channel to retry; saved approvals are preserved.";
        }
        // The modes the layer lists; one it lists but does not accept (save the stored one) is greyed.
        if (modeView?.options && modeView.accepts && !link && !meta.archived) {
            for (const cap of caps) {
                const value = cap.dataset.cap ?? "";
                const listed = modeView.options.some(option => option.value === value);
                const open = listed && (modeView.accepts.includes(value) || value === modeView.value);
                cap.hidden = !listed;
                cap.disabled = !open;
                cap.title = open ? "" : modeView.reason || "This mode cannot be chosen here.";
            }
        }
        if (views.size) {
            layerLists = true;
            void limitToLayer();
        }
        paintConfigViews(config);
    });
    // "Licenses for this channel": the Settings → Engine licenses manager for this conversation only;
    // a change reloads the engine list so the picker above offers the new license at once.
    const licenses = host.licensesManager?.(licensesRoot, {
        channelId: ch.channelId,
        label: context.channelName(ch) || ch.name || ch.slug || ch.channelId,
        changed: () => { if (card.isConnected) {
            relimit();
            engine.repaint();
            syncRuntime();
        } },
    });
    void licenses?.load();
    orgGrants.addEventListener("click", event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
            return;
        event.preventDefault();
        host.openOrganizationGrants?.();
    });
    licensesAll.addEventListener("click", event => {
        event.preventDefault();
        host.openSettings?.("engine-licenses");
    });
    runtime = host.runtimeControls?.({ channelId: ch.channelId, engine, modelSelect, effortSelect, effortLabel, model: String(meta.model || ""), effort: String(meta.effort || "") }) ?? null;
    syncRuntime();
    modelSelect.addEventListener("change", () => runtime?.modelChanged());
    // ── The secrets: each saves at once, write-only, never through the card's Save ───────────────
    mountSecretEditor(envHost, {
        api, vars: readSecretVars({ vars: meta.envVars }), userName,
        endpoint: name => channelPath(`env/${encodeURIComponent(name)}`),
        namePlaceholder: "SUPABASE_ACCESS_TOKEN",
        emptyText: "No variables — runs here use whatever login the gateway host has, plus any organization secret.",
        removeBody: "Runs in this channel stop receiving it. The value can't be recovered — you would have to issue a new one.",
        savedText: name => `Saved ${name}. It reaches the next run in this channel.`,
        onVars: vars => { secretState.textContent = secretCount(vars); },
    });
    secretState.textContent = secretCount(readSecretVars({ vars: meta.envVars }));
    mountCustomMcpEditor(customMcpHost, {
        api, servers: readCustomMcps(meta.customMcps), userName,
        endpoint: name => channelPath(`custom-mcps/${encodeURIComponent(name)}`),
        emptyText: "No custom MCP servers — runs here get the built-in connections and any Cloud MCP selected below.",
        removeBody: "Runs in this conversation stop receiving this server, including any run in progress. The token can't be recovered.",
        onCount: text => { mcpCount.textContent = text; },
    });
    mountEmailAccountEditor(emailHost, {
        api, accounts: readEmailAccounts(meta.emailAccounts), userName,
        endpoint: name => channelPath(`email-accounts/${encodeURIComponent(name)}`),
        emptyText: "No email accounts — connect one and every run here can read and send with it.",
        removeBody: "Runs in this conversation can no longer read or send with this account. The passwords can't be recovered.",
        onCount: text => { emailCount.textContent = text; },
    });
    // ── Make toolbox: the URL and a write-only key, saved with the card ──────────────────────────
    let clearMakeToolbox = false;
    let makeKey;
    const paintMakeKey = (has, last4) => {
        makeKey = tokenField({ className: "ch-make-toolbox-key", placeholder: "leave blank to keep current", has, last4, ...reveal("makeToolboxKey") });
        makeKey.input.autocomplete = "new-password";
        makeKey.input.addEventListener("input", () => { clearMakeToolbox = false; });
        makeKeyHost.replaceChildren(makeKey.element);
    };
    const paintMake = (record) => {
        makeUrl.value = String(record.makeToolboxUrl || "");
        paintMakeKey(Boolean(record.hasMakeToolboxKey), String(record.makeToolboxKeyLast4 || ""));
        makeState.textContent = record.hasMakeToolboxKey ? "saved" : "not configured";
        clearMakeToolbox = false;
    };
    paintMake(meta);
    makeUrl.addEventListener("input", () => { clearMakeToolbox = false; });
    makeClear.addEventListener("click", () => {
        clearMakeToolbox = true;
        makeUrl.value = "";
        paintMakeKey(false, "");
        makeState.textContent = "will clear on save";
        markDirty();
    });
    makeTest.addEventListener("click", async () => {
        // The typed key, else the stored one once revealed; without either the server uses the stored key.
        const key = makeKey.value() || makeKey.revealed();
        makeTest.disabled = true;
        makeState.textContent = "testing…";
        try {
            const result = await api.post(channelPath("make-toolbox-test"), { makeToolboxUrl: makeUrl.value, ...(key ? { makeToolboxKey: key } : {}) });
            const names = Array.isArray(result.tools) ? result.tools.slice(0, 3).join(", ") : "";
            makeState.textContent = `connected · ${result.count} tool${result.count === 1 ? "" : "s"}${names ? ` · ${names}` : ""}`;
        }
        catch (error) {
            makeState.textContent = `test failed · ${errorText(error)}`;
        }
        finally {
            makeTest.disabled = false;
        }
    });
    // ── Save: the full meta PUT ──────────────────────────────────────────────────────────────────
    const loadComposioConnections = mountComposioInventory(inventory, channelPath("composio-connections"), { api, autoLoad: false });
    bar.save.addEventListener("click", async () => {
        const composioToken = composio.value();
        const makeToolboxKey = makeKey.value();
        try {
            const approvals = approvedHarnesses();
            if (harnessPolicyDirty && approvals !== null && !approvals.length)
                throw new Error("Select at least one approved harness or license.");
            if (approvals !== null && !approvalAdmits(legacyAuthSource === "channel" ? "codex" : engine.value)) {
                throw new Error("Choose a channel default from its approved harnesses and licenses.");
            }
            const body = withoutLinkedFields({
                ...(harnessPolicyDirty ? { approvedEngines: approvals } : {}),
                ...channelGuestSavePatch(usersBox.dataset.ready === "1", explicitCheckedValues(usersBox), usersBox.dataset.changed === "1"),
                allowedMcps: mcps.selected("connections"),
                allowedChannelCodexMcps: mcps.selected("codex-channel")
                    .map(s => ({ id: s.id, name: s.name, kind: s.kind, serverName: s.serverName, ...(s.toolPrefix ? { toolPrefix: s.toolPrefix } : {}) })),
                ...(picker ? {
                    skills: [...picker.state.selected],
                    // A deleted template may still be referenced: keep that reference on unrelated saves (the
                    // API refuses assigning a missing template).
                    ...(!templateSelect.value || context.skillTemplates().some(t => t.slug === templateSelect.value) ? { skillTemplate: templateSelect.value } : {}),
                } : {}),
                // The mode by name; the server writes its flags (src/web/admin-posture-door.ts).
                profile: profile.value,
                access: access.value,
                ...(manage.value !== savedManageAccess ? { manageAccess: manage.value } : {}),
                allowNetwork: network.checked,
                autoMode: auto.checked,
                cleanMode: clean.checked,
                skillRuntimeSwap: skillSwap.checked,
                memory: memoryToggle.checked,
                engine: engine.value,
                // Beside the license it belongs to; "" when the choice is a single license or inherited.
                licensePool: engine.pool ?? "",
                ...(spendingLimit.value !== String(ch.meta?.monthlySpendingLimitUSD ?? "")
                    ? { monthlySpendingLimitUSD: spendingLimit.value.trim() ? Number(spendingLimit.value) : null } : {}),
                workDir: workdir.value,
                extraFolders: folders.values(),
                syncDriveFolder: drive.input.value,
                // Only once the layer showed the profile: the server changes the fields that differ.
                ...(!agentProfile.hidden ? { agentDirectory: { description: agentDescription.value, examples: exampleLines(agentExamples.value), hidden: agentHidden.checked } } : {}),
                model: modelSelect.value,
                effort: effortSelect.value,
                ...(composioToken ? { composioToken } : {}),
                // Owner labels always round-trip (empty clears them): notes, not secrets.
                composioTokenLabel: composioLabel.value,
                makeToolboxUrl: makeUrl.value,
                ...(makeToolboxKey ? { makeToolboxKey } : {}),
                ...(clearMakeToolbox ? { clearMakeToolbox: true } : {}),
            }, link?.fields);
            const result = await api.put(channelPath("meta"), body);
            // The answer is the validated, committed record: the row is reconciled from all of it, so a
            // later repaint cannot bring back a stale selection.
            ch.meta = reconcileChannelMeta(ch.meta, result.meta);
            const saved = ch.meta;
            savedManageAccess = managementPolicy(saved.manageAccess);
            manage.value = savedManageAccess;
            paintManage();
            showBudgetStatus(api, budgetStatus, ch.channelId);
            harnessPolicyDirty = false;
            if (composioToken)
                void loadComposioConnections(true);
            mcps.reset({ connections: saved.allowedMcps ?? [], "codex-channel": saved.allowedChannelCodexMcps ?? [] });
            void vpn.refresh();
            if (picker) {
                picker.state = { ...picker.state, selected: [...(saved.skills ?? [])] };
                paintPicker();
            }
            const accepted = channelGuestAcceptedIds(usersBox.dataset.ready === "1", saved.allowedUsers);
            // Repaint from what the server accepted: someone who is not an approved user and was just
            // removed from the list is locked again.
            if (accepted)
                checkboxList(usersBox, channelGuestItems(rosterMembers, accepted), accepted);
            usersBox.dataset.changed = "";
            paintMake(saved);
            paintModePill(saved);
            if (!agentProfile.hidden && saved.agentDirectory && typeof saved.agentDirectory === "object") {
                const stored = saved.agentDirectory;
                paintAgentProfile({ description: String(stored.description || ""), examples: Array.isArray(stored.examples) ? stored.examples.map(String) : [], hidden: stored.hidden === true });
            }
            // A working folder save can change the linked-folder marks of several rows: read both lists.
            await context.rowsChanged({ reread: true });
            context.dirty.clean();
            if (link?.slug !== saved.workspaceLink?.slug) {
                rerender();
                return;
            }
            // Tightening the access can take people off the named members: the server says how many, and
            // the bar stays long enough to read it.
            const namedNote = result.namedMembers?.note || "";
            bar.saved(namedNote ? `Saved. ${namedNote}` : "Saved", namedNote ? 12000 : 1500);
        }
        catch (error) {
            bar.failed(error);
        }
    });
    // Discard: paint the editor again from the row (clears the unsaved state and hides the bar).
    bar.discard.addEventListener("click", rerender);
    // ── Tabs ─────────────────────────────────────────────────────────────────────────────────────
    for (const tab of tabs) {
        tab.addEventListener("click", () => {
            for (const other of tabs)
                other.classList.toggle("active", other === tab);
            for (const pane of panes)
                pane.classList.toggle("active", pane.dataset.pane === tab.dataset.pane);
            if (tab.dataset.pane === "memory")
                void memory.load();
            if (tab.dataset.pane === "instructions")
                void instructions.load();
            if (tab.dataset.pane === "connections")
                void loadComposioConnections();
        });
    }
    if (meta.archived) {
        for (const control of card.querySelectorAll("input, select, textarea, button:not(.subtab)"))
            control.disabled = true;
    }
    // The VPN status is read once the card is in the page (it reads nothing for a detached card).
    return { card, attached: () => vpn.start() };
}

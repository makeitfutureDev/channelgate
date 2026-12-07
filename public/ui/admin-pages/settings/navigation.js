// Generated from ui/admin-pages/settings/navigation.ts by npm run build:ui.
// The Settings page's category navigation and search, ported from the admin shell's
// public/admin-settings-navigation.js: one scrolling page of sections with a category list (and a
// picker on narrow screens) that follows the scroll, a search over every card and field, and the
// entries of settings that moved to another page.
//
// The index reads labels, option names and help copy only, never a control's value: an editor can
// hold a draft, a revealed credential or its masked suffix.
import { h } from "../../kit/dom.js";
import { rankSettings } from "./search.js";
function labelText(node) {
    if (!node || node.nodeType === Node.COMMENT_NODE)
        return "";
    if (node.nodeType === Node.TEXT_NODE)
        return node.textContent ?? "";
    if (node.nodeType !== Node.ELEMENT_NODE)
        return "";
    if (node.matches("input, textarea, select, button, .state, .saved, .setcard-state"))
        return "";
    return Array.from(node.childNodes, labelText).join(" ").replace(/\s+/g, " ").trim();
}
function searchIndex(sections) {
    const entries = [];
    for (const section of sections) {
        const category = section.querySelector("h3")?.textContent ?? "";
        for (const card of section.querySelectorAll(":scope > .setcard")) {
            const title = labelText(card.querySelector("h4")) || category;
            const path = [section.dataset.group, category].join(" / ");
            const help = Array.from(card.querySelectorAll(":scope > .desc, :scope > ul"), labelText);
            entries.push({ title, path, text: help.join(" "), keywords: card.dataset.setkey, target: card, isCard: true });
            const fieldPath = path + " / " + title;
            const unavailable = (node) => {
                const hidden = node.closest("[hidden]");
                return Boolean(hidden && card.contains(hidden) && !hidden.matches(".feature-fields, [data-requires-setting], [data-mode-control]"));
            };
            for (const field of card.querySelectorAll("label, .field:not(label), .dz-row, .gchat-guide-step, tr[data-model]")) {
                if (unavailable(field) || (field.querySelector("label") && !field.matches("label")))
                    continue;
                const control = field.querySelector("input:not([type=hidden]), textarea, select, button");
                const caption = field.querySelector(":scope > span, :scope > summary, :scope > strong");
                const captionText = field.dataset.model || labelText(caption) || labelText(field) || control?.getAttribute("aria-label");
                if (!captionText)
                    continue;
                const fieldTitle = captionText.split(/ [—–] /)[0];
                const options = field.querySelector("select")?.options ?? [];
                const text = [captionText,
                    ...Array.from(options, option => option.textContent ?? ""),
                    ...Array.from(field.querySelectorAll("small, .hint, .desc, li, p"), labelText),
                ].join(" ");
                entries.push({ title: fieldTitle, path: fieldPath, text, keywords: [control?.id?.replace(/^set-/, ""), control?.dataset.role, control?.getAttribute("aria-label")].filter(Boolean).join(" "), target: field });
            }
            for (const control of card.querySelectorAll("input[aria-label], textarea[aria-label], select[aria-label]")) {
                if (unavailable(control) || control.closest("label, .field, .dz-row"))
                    continue;
                entries.push({ title: control.getAttribute("aria-label") ?? "", path: fieldPath, target: control });
            }
            for (const button of card.querySelectorAll("button")) {
                if (unavailable(button) || button.closest("label, .field, .dz-row, .reveal-wrap"))
                    continue;
                const name = button.getAttribute("aria-label") || (button.textContent ?? "").trim();
                if (name.length < 4 || /^(clear|remove|edit|settings|rename|copy|cancel|save)$/i.test(name))
                    continue;
                const context = button.closest(".lic-row")?.querySelector(".lic-name")?.textContent;
                entries.push({ title: name, path: context ? fieldPath + " / " + context : fieldPath, target: button });
            }
        }
    }
    return entries;
}
// Former Settings entries stay discoverable after their editors moved to another page. The chat
// connection entry's chat-system keywords come from the admin shell.
function destinations(chatKeywords) {
    return [
        { title: "Organization variables", path: "Variables", keywords: "global environment secrets credentials", oldIds: ["org-secrets-card", "org-secrets-editor"], href: "/variables" },
        { title: "Organization skills and connectors", path: "Skills / Organization", keywords: "global grants mcp servers", oldIds: ["org-grants-editor", "org-grant-tier"], href: "/skills#organization" },
        { title: "Skill templates", path: "Skills / Templates", keywords: "skill sets assignments", oldIds: ["skill-templates-card", "skill-templates-editor"], href: "/skills#templates" },
        { title: "New channel template", path: "Conversations / Templates", keywords: "channel defaults access templates", oldIds: ["set-templates", "tpl-channel-editor"], href: "/conversations/template/channel" },
        { title: "User DM template", path: "Conversations / Templates", keywords: "user direct message defaults access templates", oldIds: ["tpl-user-editor"], href: "/conversations/template/user" },
        { title: "Admin DM template", path: "Conversations / Templates", keywords: "admin direct message defaults access templates", oldIds: ["tpl-admin-editor"], href: "/conversations/template/admin" },
        { title: "Chat connection status", path: "System health", keywords: `${chatKeywords} connected health`.trim(), href: "/system-health#sh-chat-status" },
        { title: "Engine harness status", path: "System health", keywords: "cli versions warm sessions engine health", href: "/system-health#sh-harness-status" },
        { title: "Organization-wide run API token", path: "API", keywords: "http deprecated legacy key", conditional: true, oldIds: ["set-apikey"], href: "/api-docs#api-legacy-token" },
    ];
}
export function createNavigation(parts, options) {
    const { view, toolbar, body, nav, picker, input, panel, results, empty } = parts;
    const sections = Array.from(body.querySelectorAll(":scope > .setsec"));
    const moved = destinations(options.chatKeywords ?? "chat");
    const byId = (id) => {
        const found = id ? document.getElementById(id) : null;
        return found && body.contains(found) ? found : null;
    };
    const onSettingsPath = () => window.location.pathname === "/settings";
    let current = sections[0];
    let hasLegacyKey = false;
    let indexed = null;
    let activeQuery = "";
    let activeTarget = null;
    let programmaticScroll = -1;
    const prerequisiteHint = h("p", { class: "hint settings-prerequisite", attrs: { role: "status" } });
    body.addEventListener("change", () => prerequisiteHint.remove());
    function markCurrent(section) {
        current = section;
        for (const link of nav.querySelectorAll("a")) {
            if (link.dataset.sec === section.dataset.sec)
                link.setAttribute("aria-current", "location");
            else
                link.removeAttribute("aria-current");
        }
        picker.value = section.dataset.sec ?? "";
    }
    function choose(sec, { hash = true, scroll = true } = {}) {
        const next = sections.find(el => el.dataset.sec === sec);
        if (!next)
            return;
        prerequisiteHint.remove();
        activeTarget?.classList.remove("setting-found");
        input.value = "";
        renderSearch();
        markCurrent(next);
        if (hash && onSettingsPath())
            window.history.replaceState(window.history.state, "", "/settings#set-" + sec);
        if (scroll)
            view.scrollTop += next.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom - 12;
        programmaticScroll = view.scrollTop;
    }
    view.addEventListener("scroll", () => {
        if (activeQuery || view.scrollTop === programmaticScroll || !view.classList.contains("active"))
            return;
        const top = toolbar.getBoundingClientRect().bottom + 24;
        const section = sections.findLast(el => el.getBoundingClientRect().top <= top) || sections[0];
        if (section !== current)
            markCurrent(section);
        programmaticScroll = -1;
    }, { passive: true });
    function reveal(target, title) {
        if (!target?.isConnected)
            return;
        const section = target.closest(".setsec");
        if (!section)
            return;
        choose(section.dataset.sec ?? "", { scroll: false, hash: false });
        for (let el = target; el && el !== section; el = el.parentElement) {
            if (el.tagName === "DETAILS")
                el.open = true;
        }
        // Mode and entitlement controls own their visibility. A search never enables a feature or
        // reveals a secret to show a result.
        const card = target.closest(".setcard");
        let focus = target.matches("input, select, textarea, button") ? target
            : target.querySelector("summary, input:not([type=hidden]), select, textarea, button");
        const targetId = target.id || focus?.id || card?.id || section.id;
        if (onSettingsPath())
            window.history.replaceState(window.history.state, "", "/settings#" + encodeURIComponent(targetId));
        if (target.closest("[hidden]") || (focus && !focus.getClientRects().length)) {
            // Resolve nested settings from the outside in so the suggested control is visible.
            let prerequisite = card?.dataset.featureToggle;
            for (let el = target; el && el !== card; el = el.parentElement) {
                if (el.hidden)
                    prerequisite = el.dataset.requiresSetting || el.dataset.modeControl || prerequisite;
            }
            focus = byId(prerequisite) || card?.querySelector("summary") || null;
            if (focus && title && prerequisite) {
                prerequisiteHint.textContent = focus.type === "checkbox"
                    ? "Turn this on to configure “" + title + "”."
                    : "Change the mode to configure “" + title + "”.";
                (focus.closest("label") || focus).after(prerequisiteHint);
            }
        }
        if (focus && !focus.disabled)
            focus.focus({ preventScroll: true });
        const visible = focus?.getClientRects().length ? focus : card || target;
        visible.scrollIntoView({ block: "center" });
        programmaticScroll = view.scrollTop;
        activeTarget?.classList.remove("setting-found");
        activeTarget = visible.closest("label, summary, .field") || visible;
        activeTarget.classList.add("setting-found");
    }
    function renderSearch(limit = 40) {
        activeQuery = input.value.trim();
        const searching = Boolean(activeQuery);
        panel.hidden = !searching;
        parts.clear.hidden = !input.value;
        parts.kbd.hidden = Boolean(input.value);
        empty.hidden = true;
        results.replaceChildren();
        if (!searching)
            return;
        indexed ||= [...searchIndex(sections), ...moved.filter(item => !item.conditional || hasLegacyKey)];
        const hits = rankSettings(indexed, activeQuery);
        parts.count.textContent = hits.length + (hits.length === 1 ? " matching setting" : " matching settings");
        empty.hidden = hits.length > 0;
        if (!hits.length)
            parts.emptyQuery.textContent = "“" + activeQuery + "”";
        for (const hit of hits.slice(0, limit)) {
            const button = h("button", { attrs: { type: "button" } }, h("small", null, hit.path), h("strong", null, hit.title));
            button.addEventListener("click", () => (hit.href ? options.openDestination(hit.href) : reveal(hit.target, hit.title)));
            results.append(button);
        }
        if (hits.length > limit) {
            const more = h("button", { attrs: { type: "button" } }, "Show more results");
            more.addEventListener("click", () => {
                renderSearch(limit + 40);
                results.children[limit]?.focus();
            });
            results.append(more);
        }
    }
    let group;
    let links = null;
    let optionGroup = null;
    for (const section of sections) {
        if (section.dataset.group !== group || !links || !optionGroup) {
            group = section.dataset.group;
            links = h("div", null, h("strong", null, group ?? ""));
            nav.append(links);
            optionGroup = h("optgroup", { attrs: { label: group ?? "" } });
            picker.append(optionGroup);
        }
        const sec = section.dataset.sec ?? "";
        const title = section.querySelector("h3")?.textContent ?? "";
        const link = h("a", { attrs: { href: "#set-" + sec }, dataset: { sec } }, title);
        link.addEventListener("click", event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                return;
            event.preventDefault();
            choose(sec);
        });
        links.append(link);
        optionGroup.append(h("option", { attrs: { value: sec } }, title));
    }
    picker.addEventListener("change", () => choose(picker.value));
    input.addEventListener("input", () => {
        if (input.value.trim()) {
            renderSearch();
            view.scrollTop = 0;
        }
        else
            choose(current.dataset.sec ?? "", { hash: false });
    });
    input.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            event.preventDefault();
            results.querySelector("button")?.click();
        }
        if (event.key === "ArrowDown") {
            event.preventDefault();
            results.querySelector("button")?.focus();
        }
        if (event.key === "Escape") {
            event.preventDefault();
            choose(current.dataset.sec ?? "", { hash: false });
        }
    });
    for (const button of [parts.clear, parts.emptyClear]) {
        button.addEventListener("click", () => { choose(current.dataset.sec ?? "", { hash: false }); input.focus({ preventScroll: true }); });
    }
    const onKey = (event) => {
        if (!view.classList.contains("active"))
            return;
        const target = event.target instanceof Node && event.target.nodeType === Node.ELEMENT_NODE ? event.target : null;
        const typing = Boolean(target?.matches("input, textarea, select, [contenteditable=true]"));
        if (!(event.key === "k" && (event.ctrlKey || event.metaKey)) && !(event.key === "/" && !typing && !event.altKey && !event.ctrlKey && !event.metaKey))
            return;
        event.preventDefault();
        input.focus();
        input.select();
    };
    document.addEventListener("keydown", onKey);
    // Editors and option lists arrive asynchronously and are repainted after a save.
    const observer = new MutationObserver(() => {
        indexed = null;
        if (activeQuery)
            renderSearch();
    });
    observer.observe(body, { childList: true, characterData: true, subtree: true });
    if (current)
        choose(current.dataset.sec ?? "", { hash: false, scroll: false });
    return {
        choose,
        reveal,
        setLegacyKeyAvailable(present) {
            hasLegacyKey = Boolean(present);
            indexed = null;
            if (activeQuery)
                renderSearch();
        },
        enter(hash) {
            const linked = hash ? byId(hash.slice(1)) : null;
            if (linked && !linked.matches(".setsec"))
                return reveal(linked);
            const section = sections.find(el => "#" + el.id === hash) || current;
            if (section)
                choose(section.dataset.sec ?? "", { hash: false, scroll: Boolean(hash) });
        },
        unmount() {
            document.removeEventListener("keydown", onKey);
            observer.disconnect();
        },
    };
}

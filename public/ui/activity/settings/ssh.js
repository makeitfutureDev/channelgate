// Generated from ui/activity/settings/ssh.ts by npm run build:ui.
// Settings → SSH keys: public keys that let the person SSH into a channel's container once they
// enable access there. A key is listed by its fingerprint; a private key is never asked for.
import { button, card, drafted, empty, field, form, input, row, value, when } from "./parts.js";
export const ssh = {
    view({ data, state, locked }) {
        const k = data.ssh ?? { max: 0, keys: [] };
        const keys = Array.isArray(k.keys) ? k.keys : [];
        const list = card("Your SSH keys", `Public keys that let you SSH into a channel's container once you enable access there (ask the agent: “enable SSH access for me”). Up to ${k.max}.`, keys.map(key => row(key.fingerprint, `${key.type}${key.label ? ` · ${key.label}` : ""} · added ${when(key.createdAt)} · ${key.lastUsedAt ? `last used ${when(key.lastUsedAt)}` : "never used"}`, [button("Remove", "ssh-remove", { kind: "danger", data: { id: key.id, fingerprint: key.fingerprint }, disabled: locked })], `ssh:${key.id}`)), keys.length ? null : empty("No SSH keys registered."));
        const at = (name) => drafted(state, "ssh-add", name, "");
        const add = card("Add a public key", "Paste the single line of your .pub file. Never paste a private key.", form("ssh-add", "", [
            field("Public key", input("publicKey", { multiline: true, value: at("publicKey"), max: 16384, placeholder: "ssh-ed25519 AAAA… you@laptop", disabled: locked })),
            field("Label", input("label", { value: at("label"), max: 80, placeholder: "laptop", disabled: locked })),
        ], "Add key", "ssh-add", { locked, state }));
        return [list, add];
    },
    actions: {
        "ssh-remove": (page, action) => {
            if (!page.confirm(`Remove ${action.data.fingerprint ?? "this key"}? Every channel grant stops working for it.`))
                return undefined;
            return page.send({ action: "ssh.remove", id: action.data.id ?? "" });
        },
        "ssh-add": (page, action) => page.send({ action: "ssh.add", publicKey: value(action, "publicKey"), label: value(action, "label") }, action),
    },
};

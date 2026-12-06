// Generated from ui/kit/boot.ts by npm run build:ui.
export class BootError extends Error {
    constructor(message) {
        super(message);
        this.name = "BootError";
    }
}
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const string = value => typeof value === "string";
const number = value => typeof value === "number" && Number.isFinite(value);
const boolean = value => typeof value === "boolean";
const list = (item) => value => Array.isArray(value) && value.every(item);
const shape = (fields) => value => isRecord(value) && Object.entries(fields).every(([key, check]) => check(value[key]));
const navPage = shape({ view: string, label: string, href: string, current: boolean });
const platform = shape({ id: string, label: string, conversationLinks: string, voiceClipAutoStart: boolean, nativePersonalSettings: boolean, completionMark: string });
const releasePage = shape({ view: string, label: string, order: number, paths: list(string), requires: list(string), entry: string, styles: list(string) });
const ACTIVITY_BOOT = {
    api: number, ui: string, epoch: number, view: string, theme: string, agent: string, logoColor: string,
    base: value => typeof value === "string" && /^\/activity\/[A-Za-z0-9_-]+$/.test(value),
    csrf: value => typeof value === "string" && value.length > 0,
    themeColors: shape({ dark: string, light: string }),
    pages: list(navPage),
    features: shape({ voiceCalls: boolean, emailAccounts: boolean, admin: boolean }),
    platforms: list(platform),
    feed: shape({ defaultGroupOrder: list(string), defaultGrouping: string, columns: isRecord }),
    sub: shape({ connections: boolean, connectionsNew: boolean, emailPage: boolean }),
    prefs: shape({ automationDays: number, roiDays: number }),
};
function readBlock(id, doc) {
    const element = doc.getElementById(id);
    if (!element || element.localName !== "script" || element.getAttribute("type") !== "application/json")
        throw new BootError(`The page has no ${id} data block`);
    try {
        return JSON.parse(element.textContent ?? "");
    }
    catch {
        throw new BootError(`The ${id} data block is not valid JSON`);
    }
}
function check(data, fields, what) {
    if (!isRecord(data))
        throw new BootError(`The ${what} is not an object`);
    for (const [key, valid] of Object.entries(fields)) {
        if (!valid(data[key]))
            throw new BootError(`The ${what} has an invalid ${key}`);
    }
}
// The Activity shell's facts.
export function readActivityBoot(doc = document) {
    const data = readBlock("cg-boot", doc);
    check(data, ACTIVITY_BOOT, "Activity boot block");
    return data;
}
// The admin shell's release facts.
export function readAdminRelease(doc = document) {
    const data = readBlock("cg-ui-release", doc);
    check(data, { rev: value => value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)), epoch: number, api: number, adminPages: list(releasePage) }, "admin release block");
    return data;
}

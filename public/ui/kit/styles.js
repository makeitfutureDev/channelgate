// Generated from ui/kit/styles.ts by npm run build:ui.
// The only way a page adds a stylesheet: ensureStyles(paths) links stylesheets of the release this
// tab runs, by the paths its manifest lists (`views/table.css`). The shell already links every
// style a page's static imports need; this is for a module loaded later. Anything that is not a
// stylesheet of this release is refused before a link exists (and the page's policy, style-src
// `/ui/<revision>/`, would refuse it anyway). Inline styles are never written.
import { isReleaseFile, releaseBase } from "./modules.js";
export async function ensureStyles(paths) {
    for (const path of paths) {
        if (typeof path !== "string" || !(await isReleaseFile(path, "style")))
            throw new TypeError(`${JSON.stringify(path)} is not a stylesheet of this release`);
    }
    const base = releaseBase();
    const linked = new Set(Array.from(document.querySelectorAll('link[rel="stylesheet"]')).map(link => link.href));
    const loads = [];
    for (const path of paths) {
        const href = base + path;
        if (linked.has(href))
            continue;
        linked.add(href);
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = href;
        loads.push(new Promise((resolve, reject) => {
            link.addEventListener("load", () => resolve(), { once: true });
            link.addEventListener("error", () => reject(new Error(`The stylesheet ${path} could not be loaded`)), { once: true });
        }));
        document.head.append(link);
    }
    await Promise.all(loads);
}

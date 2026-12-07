// Generated from ui/admin-pages/settings/restart.ts by npm run build:ui.
export const RESTART_DIALOG = {
    title: "Restart the daemon?",
    body: "Wait until idle allows ongoing work to finish (up to five minutes). Force restart skips the wait and interrupts active turns and jobs; an update in progress may fail.",
    confirmLabel: "Wait until idle",
    alternativeLabel: "Force restart",
    alternativeDanger: true,
};
// Ask, request the chosen restart and watch it. Resolves once the request was sent (or refused, or
// cancelled); the watch keeps running on its timer. Returns the force flag sent, or null.
export async function restartDaemon(deps) {
    const every = deps.every ?? ((fn, ms) => setInterval(fn, ms));
    const stop = deps.stop ?? (timer => clearInterval(timer));
    const now = deps.now ?? Date.now;
    const choice = await deps.confirm(RESTART_DIALOG);
    if (!choice)
        return null;
    const force = choice === "alternative";
    let before;
    let started;
    try {
        before = await deps.api.get("/api/health");
        started = await deps.api.post("/api/daemon/restart", { force });
    }
    catch (error) {
        const body = error?.body;
        deps.say("✗ " + (body?.message || error.message));
        return force;
    }
    deps.say(force ? "Force restart requested — active work will be interrupted…" : "Checking ongoing work…");
    const deadline = now() + (force ? 0 : Number(started.waitMs || 300_000)) + 60_000;
    const timer = every(async () => {
        try {
            const health = await deps.api.get("/api/health");
            if (health.instanceId && health.instanceId !== before.instanceId) {
                stop(timer);
                deps.say("✓ back online — reloading…");
                deps.reload();
                return;
            }
            const status = await deps.api.get(`/api/daemon/restart/status?id=${encodeURIComponent(started.id ?? "")}`);
            if (status.phase === "cancelled") {
                stop(timer);
                deps.say("Restart cancelled — ongoing work is still active.");
                return;
            }
            const total = status.activity?.total;
            if (status.phase === "waiting" && total)
                deps.say(`Waiting for ${total} active work signal${total === 1 ? "" : "s"}…`);
            else if (status.phase === "restarting")
                deps.say("Restarting…");
            else
                deps.say("Checking ongoing work…");
        }
        catch {
            deps.say("Restarting…");
        }
        if (now() >= deadline) {
            stop(timer);
            deps.say("Restart status is still unresolved — reload or check gateway activity.");
        }
    }, 2000);
    return force;
}

// Slack App Home as a door of the settings layer (src/gateway/settings/): the clicking user
// Slack verified, on a surface only they see. Their own settings are all it changes.
import { personalDoor } from "../gateway/personal-settings.ts";
import type { DoorContext } from "../gateway/settings/types.ts";

export const appHomeDoor = (userId: string): DoorContext => personalDoor({ door: "menu", source: "app_home", accountId: userId, surface: "private" });

/**
 * Slack Settings → You as a door: a modal only the clicking user sees. `authorize` (when the
 * modal carries one) re-checks that they may still act in this conversation at the write.
 */
export const slackSettingsYouDoor = (userId: string, ctx: { authorize?: () => Promise<unknown> } = {}): DoorContext =>
  personalDoor({ door: "menu", source: "slack-settings", accountId: userId, surface: "private",
    admission: async () => { if (typeof ctx.authorize === "function") await ctx.authorize(); } });

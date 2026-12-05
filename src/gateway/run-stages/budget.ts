// Stage 10 of a turn: the channel's own monthly spending limit.
//
// A reached limit throws `channel_spending_limit`, which `runMessage` turns into the deliverable
// refusal; the same check runs again before every attempt, because a turn can wait a long time
// for its run slot.
import { assertChannelBudget } from "../channel-budget.js";
import type { AfterHarnessApproval, BudgetFacts } from "./types.ts";

export async function checkChannelBudget(ctx: AfterHarnessApproval): Promise<BudgetFacts> {
  const { channelId, entry } = ctx;
  await assertChannelBudget(channelId, entry.slug);
  return { budgetChecked: true };
}

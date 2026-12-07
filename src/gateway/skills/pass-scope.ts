// One workspace skill pass (skills/workspace-sync.js) provisions every conversation's folder, and
// most of what each conversation asks is the same for all of them: the Enterprise entitlements
// (a full licence verification — signature included — per question), the chat operating manual's
// file list, sources and feature conditions, the renamed-tools table. A pass runs inside its own
// scope, and inside it each such answer is computed once and reused for the rest of THAT pass.
//
// The scope is an AsyncLocalStorage: only work started from the pass sees it — a turn provisioning
// its own folder at the same moment computes everything itself — and it ends with the pass, so no
// answer is ever reused by the next pass or kept anywhere else (never on disk). The entitlement is
// still the licence plane's own verified answer (src/ee is called, never re-implemented), only
// asked once per pass instead of once per conversation and skill.
import { AsyncLocalStorage } from "node:async_hooks";
import { enterpriseFeatureEnabled } from "../../ee/feature-entitlements.js";

const scope = new AsyncLocalStorage<Map<string, unknown>>();

// Run `fn` as one pass: everything it awaits shares one fresh memo, dropped when it settles.
export function runInPass<T>(fn: () => T): T {
  return scope.run(new Map(), fn);
}

// The answer for `key` in the current pass, computed on first use; outside a pass, computed every
// time (what callers did before). A computation that fails is not kept: one that throws stores
// nothing, and a promise that rejects is dropped again, so the next asker retries.
export function passMemo<T>(key: string, compute: () => T): T {
  const memo = scope.getStore();
  if (!memo) return compute();
  if (memo.has(key)) return memo.get(key) as T;
  const value = compute();
  memo.set(key, value);
  if (value && typeof (value as any).then === "function") {
    (value as any).then(undefined, () => { if (memo.get(key) === value) memo.delete(key); });
  }
  return value;
}

// The licence plane's entitlement answer, verified once per pass (always now: no clock argument).
export function passEntitlement(key: string): boolean {
  return passMemo(`entitlement:${key}`, () => enterpriseFeatureEnabled(key));
}

// One boot timing line, so a slow start explains itself in the journal: how long the daemon took
// from process start to its chat systems connected, and which boot phase spent it.
//   [boot] ready in 9.4s (modules 2.1s, migrate 0.0s, database 0.3s, skills 1.2s, …)
// `modules` is the time before main() ran (loading the daemon's code); every later phase runs
// from the previous mark to its own.

export interface BootTimer {
  mark: (phase: string) => void;
  line: () => string;
}

const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

// `now` is milliseconds since the process started (performance.now() in Node).
export function createBootTimer(now: () => number = () => performance.now()): BootTimer {
  const phases: Array<[string, number]> = [];
  let last = 0;
  return {
    mark(phase) {
      const at = now();
      phases.push([phase, at - last]);
      last = at;
    },
    line() {
      const parts = phases.map(([phase, ms]) => `${phase} ${seconds(ms)}`).join(", ");
      return `[boot] ready in ${seconds(last)}${parts ? ` (${parts})` : ""}`;
    },
  };
}

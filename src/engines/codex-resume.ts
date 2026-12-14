// The INTERACTIVE Codex resume a person runs in a terminal (the reply footer's and `/resume`'s
// command, Settings → Diagnostics). `--no-daemon` keeps the TUI in its own process: by default
// Codex CLI (0.174 here) hands the session to a shared background `codex app-server` daemon that
// outlives the TUI by minutes and keeps the session's writer, so the thread's next gateway turn
// (`codex exec resume`, in its own process) fails with Codex's own "thread-store conflict …
// already has an active writer" until that daemon exits (recorded live, 2026-12-14). In process,
// the writer goes when the person leaves the TUI. `codex resume --help` documents the flag:
// "Run without the shared background server, even if it is already running".
export const CODEX_INTERACTIVE_RESUME = "codex resume --no-daemon";

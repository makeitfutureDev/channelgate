// The `--model` argument of a Claude Code launch.
//
// A launch with a model passes it. A NEW session with no model passes nothing: the CLI starts on
// the account's own default. A RESUMED session (`-r <id>`, and `-r <src> --fork-session`, which
// inherits the source session the same way) with no `--model` is different: Claude Code keeps the
// model the session last ran on (checked on 2.1.353, 2026-12-21). So a model an admin cleared —
// the gateway default, a conversation default, a thread pin — went on answering every thread that
// had run on it, while the gateway recorded "no model". `--model default` is the CLI's own value
// for "the account's recommended model" (accepted by `-r`, it moves the session there), which is
// what a new session with no model runs.
//
// Only on an Anthropic account route: the gateway's own login and a Claude sign-in license, whose
// environment carries nothing but the sign-in and its config dir. A provider route (an API server,
// Amazon Bedrock, Google Vertex AI, Microsoft Azure, an Anthropic-compatible provider) is left as
// it was — what `default` means on such a server is not established, and those licenses resolve a
// model of their own where they list one.
//
// `default` is an argv value only: the gateway's model for the turn stays "" (run_config, usage,
// footers, /status and the runtime identity read that, and the model the CLI reports).

export const CLAUDE_CLI_DEFAULT_MODEL = "default";

// The provider-environment keys a Claude sign-in route sets (license-adapters.js claudeRunAccess,
// bedrock.js on a subscription). Any other key points the CLI at a provider.
const ACCOUNT_ROUTE_KEYS: ReadonlySet<string> = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]);

export function claudeRouteIsAccount(providerEnv: Record<string, unknown> | null | undefined): boolean {
  if (!providerEnv) return true;
  return Object.keys(providerEnv).every((key) => ACCOUNT_ROUTE_KEYS.has(key));
}

// The value the launch passes to `--model`, or "" for no flag.
export function claudeModelArg({ model = "", resumes = false, resumeTakesCliDefault = true }: {
  model?: string;
  resumes?: boolean;
  resumeTakesCliDefault?: boolean;
}): string {
  if (model) return model;
  if (resumes && resumeTakesCliDefault) return CLAUDE_CLI_DEFAULT_MODEL;
  return "";
}

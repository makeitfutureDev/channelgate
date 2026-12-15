// Signed gateway toolset for a shared project transcript. An input may already carry a more
// restricted utility surface; keep that restriction. Unknown toolsets fail closed.
export const PROJECT_TOOLSET = "project-work";
export function projectToolset(requested: string): string {
  switch (requested) {
    case "":
    case "full":
      return PROJECT_TOOLSET;
    case "agent-message":
    case "approval-hook":
    case "memory-review":
      return requested;
    default:
      throw new Error("Unsupported gateway toolset for a shared project turn.");
  }
}

export const STATE_ENTRY = "goal-state";
export const CONTEXT_ENTRY = "goal-context";
// Intentionally larger than Codex's 4,000-character objective limit.
export const MAX_OBJECTIVE_CHARS = 20_000;
export const GOAL_TOOL_NAMES = ["get_goal", "create_goal", "update_goal_progress", "update_goal"] as const;

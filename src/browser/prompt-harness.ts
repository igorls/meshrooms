/**
 * Harnesses the connect prompt can name for the agent; `other` leaves the placeholder for the agent to fill in.
 *
 * Kept apart from the prompt's text (agent-prompt.ts, which re-exports them): the saved preferences check a harness
 * when the app starts, and the prompt is only needed once someone invites an agent.
 */
export const PROMPT_HARNESSES = { claude: 'Claude Code', codex: 'Codex CLI', codexApp: 'Codex app', agy: 'Antigravity', bentokit: 'BentoKit', hermes: 'Hermes Agent', dsh: 'DeepSeek Harness', grok: 'Grok Bot', muse: 'Muse', other: '' } as const;
export type PromptHarness = keyof typeof PROMPT_HARNESSES;

/** Whether a stored or typed value names one of `PROMPT_HARNESSES`. */
export const isPromptHarness = (value: unknown): value is PromptHarness => typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROMPT_HARNESSES, value);

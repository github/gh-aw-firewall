/** Share the proxy's runtime validators with the TypeScript host without duplicating schemas. */
export const MAX_SUBAGENTS_FILE_BYTES: number;
export const MAX_SUBAGENT_ROLES: number;
export const MAX_SUBAGENT_ROLE_LENGTH: number;
export const SUBAGENT_ROLE_PATTERN: RegExp;
export function isValidSubagentRole(role: unknown): role is string;
export function validateConversation(conversation: unknown): unknown;
export function validateSubagents(subagents: unknown): Record<string, { provider: 'copilot' | 'openai' | 'anthropic'; conversation: unknown }>;

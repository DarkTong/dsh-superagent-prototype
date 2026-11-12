/** Text markers that tell the agent's writing from a human's when both share one account. */

/**
 * The machine-readable mark of this agent's own writing. A deployment may have no separate bot account, so the agent acts
 * as a person's account and must be told apart from that person by what it writes: every comment it posts ends with this
 * marker, and every issue, pull request or merge request it opens begins with `DISCLOSURE`.
 */
export const AUTOMATION_MARKER = /<!--\s*dsh-superagent:[^\s>]+\s*-->\s*$/
/** True when `text` was written by this agent rather than by the account it shares with a person. */
export const automated = (text: string | null | undefined): boolean => AUTOMATION_MARKER.test(text ?? '')
/** The human-visible line that begins every issue, pull request, merge request and comment this agent writes. */
export const DISCLOSURE = 'This is by an automated agent, not a human.'
/**
 * True when a description is this agent's own work. It opens with `DISCLOSURE`, since a description carries no marker;
 * a person quoting that line from further down their text is not claiming to be the agent.
 */
export const automatedBody = (text: string | null | undefined): boolean => (text ?? '').trimStart().startsWith(DISCLOSURE)

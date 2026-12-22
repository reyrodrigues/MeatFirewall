/**
 * GitLab runs any line of a comment that reads `/command` ("/merge", "/close", "/approve"). Review
 * text quotes code, commit messages and model output, so none of it may be taken for one. A
 * backslash in front stops that, and Markdown does not show it.
 */
export const defuseQuickActions = (body: string): string => body.replace(/^([^\S\r\n]*)\/(?=[A-Za-z_]+(?:\s|$))/gm, "$1\\/")

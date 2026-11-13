// What a person pastes on their own computer to use labtex from git and from MCP clients (ARCH §7.6, §7.7;
// DESIGN §2.9 访问令牌, §2.12.1 Git). One place for the command lines, so the settings page, the git dialog and
// the tests agree; `origin` is the site's public origin (location.origin in the browser).

/** The paper's git address. */
export function gitRemoteUrl(origin: string, projectId: number): string {
  return `${origin}/git/${projectId}.git`;
}

/** `git clone <address> <dir>`. */
export function gitCloneCommand(origin: string, projectId: number | string, dir?: string): string {
  return `git clone ${origin}/git/${projectId}.git${dir ? ` ${dir}` : ''}`;
}

/** The MCP endpoint (Streamable HTTP). */
export function mcpUrl(origin: string): string {
  return `${origin}/mcp`;
}

/** Claude Code: one command, available in every project of the user (`-s user`). */
export function claudeMcpCommand(origin: string, secret: string): string {
  return `claude mcp add --transport http -s user labtex ${mcpUrl(origin)} --header "Authorization: Bearer ${secret}"`;
}

/** Codex reads the token from an environment variable: set it (in the shell's profile), then add the server. */
export const CODEX_TOKEN_ENV = 'LABTEX_TOKEN';
export function codexMcpCommands(origin: string, secret: string): [string, string] {
  return [`export ${CODEX_TOKEN_ENV}=${secret}`, `codex mcp add labtex --url ${mcpUrl(origin)} --bearer-token-env-var ${CODEX_TOKEN_ENV}`];
}

// needwing-plugins: receiver/src/host-env.ts
// Shared by the Codex and Antigravity adapters.

/**
 * The environment a host child gets: ours, minus anything of the receiver's own (`NEEDWING_*`). The host's agent can read its own
 * environment (a shell `env`, a prompt-injected tool call), so a Needwing key in it would be visible to an unattended turn.
 */
export function hostEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("NEEDWING_")));
}

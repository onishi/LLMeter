import { collectClaudeOAuth } from './providers/claude-oauth.mjs';
import { collectClaude } from './providers/claude.mjs';
import { collectCodex } from './providers/codex.mjs';
import { collectGitHub } from './providers/github.mjs';

export const defaultProviders = [collectClaude, collectCodex, collectGitHub];

export async function collectUsage({ providers, claudeSource = 'statusline', now = () => new Date(), ...options } = {}) {
  const selected = providers ?? (claudeSource === 'oauth' ? [collectClaudeOAuth, collectCodex, collectGitHub] : defaultProviders);
  const services = await Promise.all(selected.map(async (provider) => provider({ now, ...options })));
  return {
    version: 1,
    updatedAt: now().toISOString(),
    services,
  };
}

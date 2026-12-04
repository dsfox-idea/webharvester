import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Installs from GitHub are cached by the plugin's `version` and `claude plugin update`
 * compares only that string, so a change under plugin/ reaches users only together with
 * a new `version` in plugin/.claude-plugin/plugin.json.
 */
export class PluginVersionGate {
  static readonly manifestPath = 'plugin/.claude-plugin/plugin.json';
  static readonly repoRoot = fileURLToPath(new URL('..', import.meta.url));

  private readonly repoDir: string;

  constructor(repoDir: string = PluginVersionGate.repoRoot) {
    this.repoDir = repoDir;
  }

  /** Files under plugin/ changed since the version was last set while the version stayed the same; empty when nothing waits for a bump. */
  unreleasedChanges(): string[] {
    const lastBump = this.git('log', '-1', '--format=%H', '-G', '"version"', '--', PluginVersionGate.manifestPath);
    const released = PluginVersionGate.versionOf(this.git('show', `${lastBump}:${PluginVersionGate.manifestPath}`));
    const current = PluginVersionGate.versionOf(readFileSync(join(this.repoDir, PluginVersionGate.manifestPath), 'utf8'));
    if (current !== released) return [];
    const changed = this.git('diff', '--name-only', lastBump, '--', 'plugin');
    const untracked = this.git('ls-files', '--others', '--exclude-standard', '--', 'plugin');
    return [changed, untracked].join('\n').split('\n').filter(Boolean);
  }

  private static versionOf(manifest: string): string {
    return (JSON.parse(manifest) as { version: string }).version;
  }

  private git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.repoDir, encoding: 'utf8' }).trim();
  }
}

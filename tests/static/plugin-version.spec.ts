import { expect, test } from '@playwright/test';
import { PluginVersionGate } from '../../src/plugin-version-gate.ts';

test('every change under plugin/ comes with a new version in plugin/.claude-plugin/plugin.json', () => {
  expect(
    new PluginVersionGate().unreleasedChanges(),
    'Bump "version" in plugin/.claude-plugin/plugin.json: installs from GitHub are cached by version, so these changes would not reach them',
  ).toEqual([]);
});

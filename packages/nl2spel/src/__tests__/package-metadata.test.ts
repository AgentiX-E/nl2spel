import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

interface PackageManifest {
  name: string;
  version: string;
  peerDependencies?: Record<string, string>;
}

function readManifest(dir: string): PackageManifest {
  const file = resolve(repoRoot, 'packages', dir, 'package.json');
  return JSON.parse(readFileSync(file, 'utf8')) as PackageManifest;
}

const packages = ['nl2spel', 'nl2spel-openai', 'nl2spel-webllm'];

describe('Workspace package metadata', () => {
  it('gives every publishable package the same semantic version', () => {
    const versions = packages.map((dir) => readManifest(dir).version);
    expect(versions).toEqual(['1.5.0', '1.5.0', '1.5.0']);
  });

  it('has a changelog section for the current version', () => {
    const changelog = readFileSync(resolve(repoRoot, 'CHANGELOG.md'), 'utf8');
    const version = readManifest('nl2spel').version;
    expect(changelog).toContain(`## [${version}]`);
  });

  it.each(['nl2spel-openai', 'nl2spel-webllm'])(
    '%s requires a core package at least as new as itself',
    (dir) => {
      const manifest = readManifest(dir);
      expect(manifest.peerDependencies?.['@agentix-e/nl2spel']).toBe(`>=${manifest.version}`);
    },
  );

  it('publishes all three packages under the @agentix-e scope', () => {
    for (const dir of packages) {
      expect(readManifest(dir).name).toBe(`@agentix-e/${dir}`);
    }
  });
});

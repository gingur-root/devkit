import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, test as it } from 'vite-plus/test';

const test = it.skipIf(process.platform === 'win32');

// Exercise the shipped router without contacting a host or running the installer.
function fixture(targets?: unknown) {
  const home = mkdtempSync(join(tmpdir(), 'devkit context '));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, '.local/share/agent-context');
  mkdirSync(root, { recursive: true });
  if (targets !== undefined) writeFileSync(join(root, 'targets.json'), JSON.stringify(targets));
  for (const name of ['bun', 'ssh', 'wsl.exe']) {
    writeFileSync(
      join(home, name),
      `#!/bin/sh
if [ "$*" = '--list --running --quiet' ]; then echo Ubuntu-24.04; exit; fi
echo "${name}: $*"
case "$*" in *offline*) exit 42;; esac
`,
      { mode: 0o755 },
    );
  }
  function run(...args: string[]) {
    return spawnSync(process.execPath, ['bin/devkit.mjs', 'context', ...args], {
      env: { ...process.env, HOME: home, PATH: home },
      encoding: 'utf8',
    });
  }
  return { root, run };
}

const sha = 'a1'.repeat(20);

test('status only checks local unless --all is explicit', () => {
  const { run, root } = fixture(['ssh:vps']);
  const result = run('status', '--ref', sha);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout.trim(),
    `bun: ${root}/installer/fleet.ts personal --status --ref ${sha}`,
  );
});

test('rejects mutation flags on status and unsafe refs before starting any command', () => {
  const { run } = fixture(['ssh:vps']);
  for (const args of [
    ['status', '--force'],
    ['status', '--dry-run'],
    ...['', 'main', sha.toUpperCase(), `${sha};id`].map((ref) => ['sync', '--ref', ref]),
  ]) {
    const result = run(...args, '--all');
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
  }
});

test('status uses SSH inside the named running distro and skips stopped distros', () => {
  const { run } = fixture(['wsl:Stopped', 'wsl:Ubuntu-24.04:ssh:vps']);
  const result = run('status', '--all');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Stopped is not running/);
  assert.doesNotMatch(result.stdout, /--distribution Stopped/);
  assert.match(
    result.stdout,
    /--distribution Ubuntu-24.04 --exec ssh .*BatchMode=yes .*vps .*devkit context status$/m,
  );
});

test('sync continues after failures and never forwards --all or unsafe targets', () => {
  const { run } = fixture([
    'ssh:offline',
    'ssh:-V',
    'wsl:foo;id',
    'wsl:Ubuntu-24.04:ssh:-V',
    12,
    'wsl:Ubuntu-24.04',
    'ssh:vps',
  ]);
  const result = run('sync', '--all', '--dry-run', '--force', '--ref', sha);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /ssh:offline.*42/);
  assert.match(result.stderr, /invalid target/i);
  const calls = result.stdout.split('\n').filter((line) => /^(bun|ssh|wsl.exe):/.test(line));
  assert.equal(calls.length, 4);
  assert.match(calls[0] ?? '', /personal --sync --dry-run --force --ref/);
  assert.match(calls[2] ?? '', /--distribution Ubuntu-24.04 .*\.local\/bin:.*vite-plus\/bin/);
  assert.match(calls[3] ?? '', /BatchMode=yes .*vps .*\.local\/bin/);
  for (const call of calls.slice(1)) {
    assert.ok(call.endsWith(`devkit context sync --dry-run --force --ref ${sha}`));
    assert.ok(!call.includes('--all'));
  }
});

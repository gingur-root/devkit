import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// gingur/agent-context#51, fc57542d47c5de37df8927bc8462a23723780e4c. Upgrade together.
const installer = {
  'fleet.ts': 'e0faf756def84b8d1fb90f6449fc1cf13799b025ccecc6af22f27a7b9fb280e3',
  'standard.ts': '8e1bbafafdb520378fe2d989f3afe1553ff2d9629843c1d7680b752540032427',
  'tree-hash.ts': '9d4d8f355a2079fabe41748026aab70b23f5263f1f0365606f49af21069ff33e',
};

export function fleetSnapshot(dir: string) {
  if (!isAbsolute(dir)) throw new Error('DEVKIT_FLEET_DIR must be absolute');
  const token = process.env.FLEET_TOKEN?.trim();
  if (!token) throw new Error('Fleet requires FLEET_TOKEN');
  if (token === process.env.GH_TOKEN?.trim())
    throw new Error('FLEET_TOKEN must be distinct from GH_TOKEN');
  // Run only the bytes we checked, outside the workspace and its Bun and gh settings.
  const cwd = mkdtempSync('/tmp/devkit-fleet-');
  try {
    for (const [name, hash] of Object.entries(installer)) {
      const source = readFileSync(join(dir, name));
      if (createHash('sha256').update(source).digest('hex') !== hash)
        throw new Error(`Unreviewed ${name}`);
      writeFileSync(join(cwd, name), source, { flag: 'wx' });
    }
    const snapshot = join(cwd, 'snapshot');
    const result = spawnSync('/usr/local/bin/bun', ['fleet.ts', 'runner', snapshot], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GH_TOKEN: token,
        HOME: cwd,
        TMPDIR: cwd,
        GITHUB_ACTIONS: 'true',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      // Bun includes source excerpts and response data. Only repeat known diagnostics.
      const failure = /^(TypeError|SyntaxError|RangeError|Error|error): (.*)$/m.exec(result.stderr);
      const reason = [
        'Expected protected main',
        'Main must be a merged PR',
        'Unexpected link or special file in main',
        'Expected one complete portable standard',
        "Standard exceeds Amp's global guidance limit",
        'Untrusted snapshot parent',
        'gh failed',
        'tar failed',
        'JSON Parse error',
        'ENOENT',
        'EACCES',
        'ENOSPC',
      ].find((message) => failure?.[2]?.startsWith(message));
      throw new Error(
        `Fleet runner failed (${result.signal ?? result.status}): ${reason ?? failure?.[1] ?? 'unknown installer error'}`,
      );
    }
    const sha = readFileSync(join(snapshot, 'revision'), 'utf8').trim();
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid fleet revision');
    const skill = readFileSync(join(snapshot, '.devkit/skills/agent-context/SKILL.md'), 'utf8');
    return { sha, skill };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

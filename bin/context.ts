import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { InvalidArgumentError } from 'commander';
import type { ParsedCommand } from './command.ts';

interface Options {
  all?: boolean;
  ref?: string;
  dryRun?: boolean;
  force?: boolean;
}

type Invocation = [string, ...string[]];

function ssh(host: string, command: string): Invocation {
  return [
    'ssh',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=yes',
    '--',
    host,
    command,
  ];
}

function remote(target: string, command: string): Invocation {
  const direct = /^ssh:([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(target);
  if (direct?.[1]) return ssh(direct[1], command);
  const via = /^wsl:([A-Za-z0-9][A-Za-z0-9._-]*)(?::ssh:([A-Za-z0-9][A-Za-z0-9._-]*))?$/.exec(
    target,
  );
  if (!via?.[1]) throw new Error('invalid target');
  const [, distro, host] = via;
  const list = spawnSync('wsl.exe', ['--list', '--running', '--quiet'], { cwd: homedir() });
  if (list.error) throw list.error;
  // wsl.exe normally writes UTF-16LE to pipes, unless WSL_UTF8 is enabled.
  const decode = (data: Buffer) => data.toString(data.includes(0) ? 'utf16le' : 'utf8').trim();
  if (list.status !== 0)
    throw new Error(`wsl.exe --list failed: ${decode(list.stderr) || decode(list.stdout)}`);
  const running = decode(list.stdout).split(/\r?\n/);
  if (!running.includes(distro)) throw new Error(`${distro} is not running`);
  const args = host ? ssh(host, command) : ['sh', '-c', command];
  return ['wsl.exe', '--distribution', distro, '--exec', ...args];
}

function targets(root: string): unknown[] {
  const file = join(root, 'targets.json');
  try {
    const entries: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error('expected a JSON array');
    return [...new Set(entries)];
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw new Error(`${file}: ${error instanceof SyntaxError ? 'invalid JSON' : String(error)}`);
  }
}

function execute([program, ...args]: Invocation, cwd: string) {
  // Never load a calling repository's Bun configuration or .env during personal sync.
  const result = spawnSync(program, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.signal ?? result.status})`);
}

export function contextCommand(verb: 'status' | 'sync'): ParsedCommand<Options> {
  const status = verb === 'status';
  return {
    kind: 'parsed',
    describe: status
      ? 'Check personal agent context without changes'
      : 'Sync personal agent context',
    configure(command) {
      command
        .option('--all', 'include registered targets')
        .option('--ref <sha>', 'pin a commit', (value) => {
          if (!/^[a-f0-9]{40}$/.test(value))
            throw new InvalidArgumentError('expected 40 lowercase hex digits');
          return value;
        });
      if (!status) command.option('--dry-run', 'preview changes').option('--force', 'force sync');
    },
    run({ all, ref, dryRun, force }) {
      const root = join(homedir(), '.local/share/agent-context');
      const flags: string[] = [];
      if (dryRun) flags.push('--dry-run');
      if (force) flags.push('--force');
      if (ref) flags.push('--ref', ref);
      // SSH and sh parse this line. Only fixed tokens and the validated SHA enter it.
      const command = [
        'PATH="$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:$PATH"',
        'devkit',
        'context',
        verb,
        ...flags,
      ].join(' ');
      function attempt(label: string, action: () => void) {
        try {
          action();
        } catch (error) {
          console.error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
      }
      if (all) console.log('[local]');
      attempt('local', () =>
        execute(
          [
            'bun',
            join(root, 'installer/fleet.ts'),
            'personal',
            // Older installers accept bare personal runs without verifying a revision.
            status ? '--status' : '--sync',
            ...flags,
          ],
          root,
        ),
      );
      if (!all) return;
      attempt('targets.json', () => {
        for (const [index, entry] of targets(root).entries()) {
          const label =
            typeof entry === 'string' && /^[A-Za-z0-9:._-]+$/.test(entry)
              ? entry
              : `target ${index + 1}`;
          console.log(`[${label}]`);
          attempt(label, () => execute(remote(label, command), homedir()));
        }
      });
    },
  };
}

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** Issue 397: a slow or noisy command must not end the Run. runner.py runs here directly, without a container. */
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'aeeis-limits-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function shell(command: string, timeout = 20, settings = ''): { ok: boolean; output: any; error?: string; status?: string; code?: string | null } {
  const code = `import json, sys
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(join(process.cwd(), 'sandbox'))})
import runner
base = Path(${JSON.stringify(root)})
runner.ROOT, runner.LIVE, runner.OUTPUT_LOGS = base / 'work', base / 'live', base / 'logs'
runner.ROOT.mkdir(exist_ok=True)
# The container runs commands as root. Elsewhere on Linux /root is closed, and bash would say so on stderr.
start = runner.subprocess.Popen
runner.subprocess.Popen = lambda *args, **options: start(*args, **{**options, 'env': {**options['env'], 'HOME': str(base)}})
${settings}
try:
    print(json.dumps({'ok': True, 'output': runner.perform('shell', {'command': sys.argv[1]}, float(sys.argv[2]))}))
except runner.ToolError as error:
    print(json.dumps({'ok': False, 'error': str(error), 'status': error.status, 'code': error.code, 'output': error.details}))`;
  const run = spawnSync('python3', ['-I', '-c', code, command, String(timeout)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(run.stderr);
  return JSON.parse(run.stdout);
}

describe('runner.py command limits', () => {
  it('returns short output whole, with no log file', () => {
    expect(shell('echo out; echo err >&2')).toEqual({ ok: true, output: { stdout: 'out\n', stderr: 'err\n', exitCode: 0 } });
    expect(readdirSync(root)).not.toContain('logs');
  });

  it('lets a noisy command finish, and keeps all it printed in a file outside the workspace', () => {
    const { ok, output } = shell('echo first; head -c 200000 /dev/zero | tr "\\0" x; echo; echo last; echo warned >&2; touch done');
    expect(ok).toBe(true);
    expect(output).toMatchObject({ exitCode: 0, truncated: true, stderr: 'warned\n' });
    expect(output.stdout.startsWith('first\n')).toBe(true);
    expect(output.stdout.endsWith('last\n')).toBe(true);
    expect(output.stdout).toContain('bytes left out');
    expect(output.stdout.length).toBeLessThan(25_000);
    const log = readFileSync(output.fullOutput, 'utf8');
    expect(log.length).toBe(output.outputBytes);
    expect(log.startsWith('first\nxxx')).toBe(true);
    expect(readdirSync(join(root, 'work'))).toEqual(['done']);
    expect(readdirSync(join(root, 'logs'))).toHaveLength(1);
  });

  it('stops a command at its time limit as a failure, with what it printed and changed', () => {
    const result = shell('echo started; touch before; sleep 30; touch after', 1);
    expect(result).toMatchObject({ ok: false, status: 'failed', code: 'command_timeout', output: { stdout: 'started\n' } });
    expect(result.error).toContain('timed out after 1 seconds');
    expect(readdirSync(join(root, 'work'))).toEqual(['before']);
  });

  it('stops an endless printer at its time limit, with the log and the live view kept small', () => {
    const result = shell('yes', 1, 'runner.LOG_LIMIT = 100000');
    expect(result).toMatchObject({ ok: false, status: 'failed', code: 'command_timeout', output: { truncated: true, fullOutputBytes: 100_000 } });
    expect(result.error).toContain(result.output.fullOutput);
    expect(readFileSync(result.output.fullOutput)).toHaveLength(100_000);
    expect(readFileSync(join(root, 'live', 'foreground.log')).length).toBeLessThanOrEqual(256 * 1024);
  });

  it('keeps only the newest logs, and reports an error exit with its code and output', () => {
    for (let i = 0; i < 5; i++) shell('head -c 2000 /dev/zero', 20, 'runner.LOGS_KEPT = 3');
    expect(readdirSync(join(root, 'logs'))).toHaveLength(3);
    expect(shell('echo bad; exit 3')).toMatchObject({ ok: false, status: 'failed', code: 'command_failed', error: 'Command exited with code 3; files it already changed stay changed.', output: { stdout: 'bad\n', exitCode: 3 } });
    const noisy = shell('head -c 60000 /dev/zero; exit 1');
    expect(noisy.code).toBe('command_failed');
    expect(noisy.error).toContain(noisy.output.fullOutput);
  });
});

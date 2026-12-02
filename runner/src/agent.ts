import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settings } from './runner';

const OUTPUT_MAX = 4 * 1024 * 1024;

// Read rules cover Grep and Glob too: the CLI matches file permissions only against Read and Edit rules.
const DENIED = ['Read(//proc/**)', 'Read(//etc/**)', 'Read(//home/**)', 'Read(//root/**)'];

/**
 * One headless run of the agent over the checkout: read, grep and glob, plus the proxy's draw tools.
 * Its environment is PATH, a fresh HOME and the model key, nothing else. `command` is for tests.
 */
export async function draw(opts: { dir: string; prompt: string; proxy: { url: string; token: string }; signal: AbortSignal; command?: string; modelKey?: string; model?: string; maxUsd?: number }): Promise<void> {
  const s = settings();
  // The file tools reach only the checkout (its real path); dontAsk denies every read the rule does not allow.
  const dir = await realpath(opts.dir);
  const model = opts.model ?? s.model;
  const mcpConfig = JSON.stringify({ mcpServers: { draw: { type: 'http', url: opts.proxy.url, headers: { Authorization: `Bearer ${opts.proxy.token}` } } } });
  const args = [
    // The prompt goes on stdin: with a diff it can pass Linux's 128 KiB limit on one argv string.
    '-p', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', mcpConfig,
    '--tools', 'Read,Grep,Glob', '--allowedTools', `Read(/${dir}/**)`, 'mcp__draw', '--disallowedTools', ...DENIED, '--permission-mode', 'dontAsk',
    '--max-budget-usd', String(opts.maxUsd ?? s.maxUsd), '--output-format', 'json', ...(model ? ['--model', model] : []),
  ];
  const home = await mkdtemp(join(tmpdir(), 'draw-agent-home-'));
  try {
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      // shortcut: the agent runs as the runner's own user, so the runner's process environment is protected only by
      // the tool rules above; give each job a separate user or sandbox if the agent ever gets more than file tools.
      const child = spawn(opts.command ?? 'claude', args, {
        cwd: dir, signal: opts.signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: opts.modelKey ?? s.modelKey, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      });
      child.stdin.on('error', () => {}); // a child that exits before reading reports through its exit code
      child.stdin.end(opts.prompt);
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { if (stdout.length < OUTPUT_MAX) stdout += chunk; });
      child.stderr.on('data', chunk => { if (stderr.length < OUTPUT_MAX) stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stdout, stderr }));
    });
    let result: { is_error?: unknown; subtype?: unknown; result?: unknown } | undefined;
    try { result = JSON.parse(stdout); } catch { result = undefined; }
    if (code !== 0 || !result || result.is_error) {
      const why = result ? `${String(result.subtype ?? 'error')}: ${String(result.result ?? '')}` : stderr.trim().split('\n').slice(-3).join(' ');
      throw new Error(`The agent did not finish (exit ${code}): ${why.slice(0, 1000)}`);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

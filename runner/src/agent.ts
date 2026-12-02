import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settings } from './runner';

const OUTPUT_MAX = 4 * 1024 * 1024;

/**
 * One headless run of the agent over the checkout: read, grep and glob, plus the proxy's draw tools.
 * Its environment is PATH, a fresh HOME and the model key, nothing else. `command` is for tests.
 */
export async function draw(opts: { dir: string; prompt: string; proxy: { url: string; token: string }; signal: AbortSignal; command?: string; modelKey?: string; model?: string; maxUsd?: number }): Promise<void> {
  const s = settings();
  const model = opts.model ?? s.model;
  const mcpConfig = JSON.stringify({ mcpServers: { draw: { type: 'http', url: opts.proxy.url, headers: { Authorization: `Bearer ${opts.proxy.token}` } } } });
  const args = [
    '-p', opts.prompt, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', mcpConfig,
    '--tools', 'Read,Grep,Glob', '--allowedTools', 'Read', 'Grep', 'Glob', 'mcp__draw', '--permission-mode', 'dontAsk',
    '--max-budget-usd', String(opts.maxUsd ?? s.maxUsd), '--output-format', 'json', ...(model ? ['--model', model] : []),
  ];
  const home = await mkdtemp(join(tmpdir(), 'draw-agent-home-'));
  try {
    const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(opts.command ?? 'claude', args, {
        cwd: opts.dir, signal: opts.signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: home, ANTHROPIC_API_KEY: opts.modelKey ?? s.modelKey },
      });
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

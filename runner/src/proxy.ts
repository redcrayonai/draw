/**
 * The agent's only draw tools: a stateless MCP server on loopback that forwards to the agent
 * server with the job's board key and board id filled in. The agent sees neither, and cannot
 * open, branch or chat on another board.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

const HIDDEN = new Set(['start_session', 'create_branch', 'submit_branch', 'open_incident', 'start_chat', 'start_tap', 'watch_marks', 'wait_for_marks', 'reply_to_mark']);
const PROTOCOL = '2025-06-18';
const BODY_MAX = 4 * 1024 * 1024;

interface Tool { name: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown> }
interface Rpc { jsonrpc: '2.0'; id?: string | number | null; result?: Record<string, unknown>; error?: { code: number; message: string } }

/** A client of the agent server: streamable HTTP, JSON or one-message event-stream answers, session id echoed. */
function upstream(mcpUrl: string, boardKey: string) {
  let session: string | undefined;
  let next = 1;
  return async (method: string, params?: unknown): Promise<Rpc | undefined> => {
    const notification = method.startsWith('notifications/');
    const id = notification ? undefined : next++;
    const response = await fetch(mcpUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(120_000),
      headers: { authorization: `Bearer ${boardKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL, ...(session ? { 'mcp-session-id': session } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params === undefined ? {} : { params }) }),
    });
    session = response.headers.get('mcp-session-id') ?? session;
    const text = await response.text();
    if (!response.ok) throw new Error(`The agent server answered ${method} with HTTP ${response.status}`);
    if (notification) return undefined;
    const messages = (response.headers.get('content-type') ?? '').includes('text/event-stream')
      ? text.split(/\r?\n\r?\n/).map(event => event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n')).filter(Boolean).map(d => JSON.parse(d) as Rpc)
      : [JSON.parse(text) as Rpc];
    const reply = messages.find(m => m.id === id);
    if (!reply) throw new Error(`The agent server sent no answer to ${method}`);
    return reply;
  };
}

const toolText = (reply: Rpc | undefined) => {
  const content = reply?.result?.content as { type: string; text?: string }[] | undefined;
  return content?.find(c => c.type === 'text')?.text ?? reply?.error?.message ?? '';
};

export async function startProxy(opts: { mcpUrl: string; boardKey: string; board: string; capture?: string }): Promise<{ url: string; token: string; close: () => Promise<void> }> {
  const call = upstream(opts.mcpUrl, opts.boardKey);
  await call('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'draw-runner', version: '0.1.0' } });
  await call('notifications/initialized');
  const started = await call('tools/call', { name: 'start_session', arguments: { link: opts.board, ...(opts.capture ? { capture: opts.capture } : {}) } });
  if (started?.error || started?.result?.isError) throw new Error(`start_session failed: ${toolText(started).slice(0, 500)}`);
  const boardId = (JSON.parse(toolText(started)) as { id?: unknown }).id;
  if (typeof boardId !== 'number' && typeof boardId !== 'string') throw new Error('start_session returned no board id');

  // shortcut: one tools/list page, read once per job; follow nextCursor if the agent server ever paginates.
  const listed = await call('tools/list');
  const boardTools = new Set<string>();
  const tools = ((listed?.result?.tools ?? []) as Tool[]).filter(t => !HIDDEN.has(t.name)).map(t => {
    const schema = t.inputSchema;
    if (!schema?.properties || !('board' in schema.properties)) return t;
    boardTools.add(t.name);
    const { board: _board, ...properties } = schema.properties;
    return { ...t, inputSchema: { ...schema, properties, ...(schema.required ? { required: schema.required.filter(r => r !== 'board') } : {}) } };
  });
  const known = new Set(tools.map(t => t.name));

  const token = randomBytes(32).toString('base64url');
  const expected = Buffer.from(`Bearer ${token}`);
  const answer = async (body: { id?: Rpc['id']; method?: unknown; params?: { name?: unknown; arguments?: unknown; protocolVersion?: unknown } }): Promise<Rpc | undefined> => {
    const id = body.id ?? null;
    const error = (code: number, message: string): Rpc => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (body.method === 'initialize') return { jsonrpc: '2.0', id, result: { protocolVersion: typeof body.params?.protocolVersion === 'string' ? body.params.protocolVersion : PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'draw', version: '0.1.0' } } };
    if (body.id === undefined) return undefined; // a notification
    if (body.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (body.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
    if (body.method !== 'tools/call') return error(-32601, 'Method not found');
    const name = body.params?.name;
    if (typeof name !== 'string' || !known.has(name)) return error(-32602, `Unknown tool: ${String(name).slice(0, 100)}`);
    const args = body.params?.arguments && typeof body.params.arguments === 'object' && !Array.isArray(body.params.arguments) ? { ...body.params.arguments as Record<string, unknown> } : {};
    delete args.board;
    if (boardTools.has(name)) args.board = String(boardId);
    try { return { ...(await call('tools/call', { name, arguments: args }))!, id }; }
    catch (e) { return error(-32603, e instanceof Error ? e.message.slice(0, 300) : 'The agent server did not answer'); }
  };

  const server = createServer((request: IncomingMessage, response) => {
    const send = (status: number, body?: unknown) => { response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' }); response.end(body === undefined ? undefined : JSON.stringify(body)); };
    void (async () => {
      const supplied = Buffer.from(request.headers.authorization ?? '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { send(401, { error: 'Unauthorized' }); return; }
      if (request.method !== 'POST') { send(405, { error: 'Method not allowed' }); return; }
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > BODY_MAX) { send(413, { error: 'Request too large' }); return; }
        chunks.push(Buffer.from(chunk));
      }
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
      if (!body || typeof body !== 'object' || Array.isArray(body)) { send(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }); return; }
      const reply = await answer(body as Parameters<typeof answer>[0]);
      if (reply) send(200, reply); else send(202);
    })().catch(error => {
      if (!response.headersSent) send(200, { jsonrpc: '2.0', id: null, error: { code: -32603, message: error instanceof Error ? error.message.slice(0, 300) : 'Internal error' } });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const close = () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
  return { url, token, close };
}

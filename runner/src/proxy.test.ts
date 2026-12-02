import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { startProxy } from './proxy';

interface Seen { auth?: string; session?: string; body: { method: string; params?: { name?: string; arguments?: Record<string, unknown> } } }

/** A fake agent server: answers initialize over event-stream with a session id, everything else as JSON. */
async function upstream() {
  const seen: Seen[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    seen.push({ auth: request.headers.authorization, session: request.headers['mcp-session-id'] as string | undefined, body });
    if (body.id === undefined) { response.writeHead(202).end(); return; }
    const reply = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'initialize') {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' });
      response.end(`event: message\ndata: ${reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'up', version: '1' } })}\n\n`);
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    if (body.method === 'tools/list') {
      const schema = (extra: Record<string, unknown>) => ({ type: 'object', properties: { board: { type: 'string' }, ...extra }, required: ['board', ...Object.keys(extra)] });
      response.end(reply({ tools: [
        { name: 'start_session', inputSchema: { type: 'object', properties: { link: { type: 'string' } } } },
        { name: 'create_node', inputSchema: schema({ label: { type: 'string' } }) },
        { name: 'get_board', inputSchema: schema({}) },
        { name: 'create_branch', inputSchema: schema({ name: { type: 'string' } }) },
        { name: 'watch_marks', inputSchema: schema({}) },
      ] }));
      return;
    }
    if (body.params.name === 'start_session') { response.end(reply({ content: [{ type: 'text', text: JSON.stringify({ board: 'Main', id: 41, url: 'https://draw.example/#b=main' }) }] })); return; }
    response.end(reply({ content: [{ type: 'text', text: 'committed id=7 board=Main' }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('the proxy hides the board and the key from the agent and pins every call to the job board', async () => {
  const up = await upstream();
  const proxy = await startProxy({ mcpUrl: up.url, boardKey: 'rk_boardkey', board: 'https://draw.example/#b=main', capture: `cap_${'A'.repeat(22)}` });
  const rpc = (body: unknown, token = proxy.token) => fetch(proxy.url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  try {
    assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+\//);
    const start = up.seen.find(s => s.body.params?.name === 'start_session');
    assert.deepEqual(start?.body.params?.arguments, { link: 'https://draw.example/#b=main', capture: `cap_${'A'.repeat(22)}` });

    assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong')).status, 401);
    assert.equal((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '')).status, 401);

    const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a', version: '1' } } })).json();
    assert.equal(init.result.serverInfo.name, 'draw');
    assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

    const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    const names = list.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names, ['create_node', 'get_board']);
    assert.ok(!JSON.stringify(list).includes('"board"'), 'no board property or requirement');
    assert.deepEqual(list.result.tools[0].inputSchema.required, ['label']);

    const call = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'create_node', arguments: { board: '999', label: 'Cache' } } })).json();
    assert.equal(call.result.content[0].text, 'committed id=7 board=Main');
    const forwarded = up.seen[up.seen.length - 1];
    assert.deepEqual(forwarded.body.params?.arguments, { board: '41', label: 'Cache' });
    assert.equal(forwarded.session, 'sess-1', 'the session id is echoed');

    const refused = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_branch', arguments: { name: 'x' } } })).json();
    assert.ok(refused.error, 'a hidden tool cannot be called');
    assert.ok(up.seen.every(s => s.auth === 'Bearer rk_boardkey'), 'upstream always gets the board key');
  } finally { await proxy.close(); await up.close(); }
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reinitializeGemini } = require('../src/ai/gemini');
const { selectProvider } = require('../src/ai/providers');
const { testMcpConnection } = require('../src/mcp/client');
const { getConnections } = require('../src/mcp/settings');

const SCHEMA = { type: 'object', properties: { query: { type: 'string' } } };
const CATALOG = 'https://catalog.example/mcp';
const OTHER = 'https://other.example/mcp';
const TOKEN = 'fake-catalog-bearer';

function mcpReply(id, result) {
    return Response.json({ jsonrpc: '2.0', id, result });
}

function geminiReply(parts, stop = 'STOP') {
    return Response.json({
        candidates: [{ content: { role: 'model', parts }, finishReason: stop }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 3 }
    });
}

function fixture(t, handleGemini = () => { throw new Error('Unexpected model request'); }) {
    const saved = {};
    const settings = {
        PELLI_MCP_SERVERS: JSON.stringify({
            catalog: { url: CATALOG, tools: ['search', 'read'] },
            other: { url: OTHER, tools: ['read'] }
        }),
        PELLI_MCP_TOKEN_CATALOG: TOKEN,
        PELLI_MCP_TOKEN_OTHER: 'other-token',
        GEMINI_API_KEY: 'fixture-gemini-key'
    };
    for (const [name, value] of Object.entries(settings)) {
        saved[name] = process.env[name];
        process.env[name] = value;
    }
    t.after(() => {
        for (const [name, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });
    reinitializeGemini(settings.GEMINI_API_KEY);
    const calls = [];
    const requests = [];
    let session = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
            const request = JSON.parse(init.body);
            requests.push(request);
            return handleGemini(request, requests.length);
        }
        const endpoint = String(url);
        const headers = new Headers(init.headers);
        const request = init.body ? JSON.parse(init.body) : {};
        calls.push({ endpoint, method: init.method, headers, request });
        assert.equal(init.redirect, 'error');
        if (endpoint !== CATALOG) throw new Error('Connected to a server without a group grant');
        if (headers.get('authorization') !== `Bearer ${TOKEN}`) {
            return new Response(`Credentials rejected: ${TOKEN}`, { status: 401 });
        }
        if (init.method === 'GET') return new Response(null, { status: 405 });
        if (init.method === 'DELETE') return new Response(null, { status: 204 });
        if (request.method === 'initialize') {
            const response = mcpReply(request.id, {
                protocolVersion: request.params.protocolVersion,
                capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' }
            });
            response.headers.set('mcp-session-id', `fixture-${++session}`);
            return response;
        }
        if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (request.method === 'tools/list') {
            return mcpReply(request.id, request.params.cursor
                ? { tools: [{ name: 'search', inputSchema: SCHEMA }, { name: 'read', inputSchema: SCHEMA }] }
                : { tools: [{ name: 'new_tool', inputSchema: SCHEMA }], nextCursor: 'page-2' });
        }
        if (request.method === 'tools/call') {
            return mcpReply(request.id, {
                content: [{ type: 'text', text: `group result with ${TOKEN}` }]
            });
        }
        throw new Error('Unexpected MCP request.');
    });
    return { calls, requests };
}

function reply(groupId, grants, groupName) {
    const { call, config } = selectProvider({
        group_id: groupId, ai_provider: 'gemini', ai_model: 'gemini-3.1-pro-preview',
        claude_mcp_tools: JSON.stringify(grants)
    }, {});
    return call({
        groupName, senderId: '123@c.us', recentMessages: [], googleSearchEnabled: true
    }, config, `${groupName} persona`);
}

test('Gemini exposes and invokes only current group grants through Bearer MCP', async t => {
    const marker = 'opaque-thought-signature';
    const { calls, requests } = fixture(t, (request, turn) => {
        if (turn === 1) {
            const [declaration] = request.tools.flatMap(tool => tool.functionDeclarations || []);
            return geminiReply([
                { functionCall: { id: 'call1', name: declaration.name, args: { query: 'first' } }, thoughtSignature: marker },
                { functionCall: { id: 'call2', name: 'mcp_2_catalog_read', args: {} } },
                { functionCall: { id: 'call3', name: 'mcp_3_catalog_new_tool', args: {} } }
            ]);
        }
        if (turn === 3) {
            const [declaration] = request.tools.flatMap(tool => tool.functionDeclarations || []);
            return geminiReply([{ functionCall: { id: 'call1', name: declaration.name, args: {} } }]);
        }
        const text = { 2: 'First group reply', 4: 'Second group reply', 5: 'Empty group reply' };
        return geminiReply([{ text: text[turn] }]);
    });

    assert.equal((await reply('first@g.us', { catalog: ['search'], other: [] }, 'First group')).response, 'First group reply');
    assert.equal((await reply('second@g.us', { catalog: ['read'] }, 'Second group')).response, 'Second group reply');
    assert.equal((await reply('empty@g.us', { catalog: [] }, 'Empty group')).response, 'Empty group reply');
    const toolCalls = calls.filter(call => call.request.method === 'tools/call');
    assert.deepEqual(toolCalls.map(call => call.request.params.name), ['search', 'read']);
    assert.deepEqual(toolCalls.map(call => call.headers.get('mcp-session-id')), ['fixture-1', 'fixture-2']);
    assert.deepEqual([...new Set(calls.map(call => call.endpoint))], [CATALOG]);
    assert.equal(calls.filter(call => call.request.method === 'initialize').length, 2);
    assert.equal(calls.filter(call => call.method === 'DELETE').length, 2);
    assert.deepEqual(requests[0].tools.map(tool => Object.keys(tool)[0]), ['googleSearch', 'urlContext', 'functionDeclarations']);
    assert.deepEqual(requests[0].tools.flatMap(tool => tool.functionDeclarations || []).map(declaration => declaration.name),
        ['mcp_1_catalog_search']);
    assert.equal(requests[1].contents.at(-2).parts[0].thoughtSignature, marker);
    const feedback = requests[1].contents.at(-1).parts.map(part => part.functionResponse);
    assert.equal(feedback[0].id, 'call1');
    assert.match(feedback[0].response.content, /group result with \[redacted\]/);
    assert.match(feedback[1].response.error, /unavailable/);
    assert.match(feedback[2].response.error, /unavailable/);
    assert.doesNotMatch(JSON.stringify(requests), new RegExp(TOKEN));
    assert.doesNotMatch(JSON.stringify(requests[2]), /First group|group result|mcp_1_catalog_search/);
    assert.doesNotMatch(JSON.stringify(requests[4]), /First group|Second group|group result|functionDeclarations/);
});

test('connection probe verifies only granted tools and sanitizes authentication failures', async t => {
    const { calls } = fixture(t);
    const connection = { ...getConnections().get('catalog'), tools: ['search'] };
    assert.deepEqual(await testMcpConnection({ ...connection, tools: [] }), { status: 'failed', tools: [] });
    assert.equal(calls.length, 0);
    assert.deepEqual(await testMcpConnection(connection), { status: 'connected', tools: ['search'] });
    assert.deepEqual(await testMcpConnection({ ...connection, token: 'wrong-token' }), { status: 'needs-auth', tools: [] });
    assert.equal(calls.some(call => call.request.method === 'tools/call'), false);
});

test('Gemini falls back on an unsupported grounding combination and never replays a completed MCP call', async t => {
    const { calls, requests } = fixture(t, (request, turn) => {
        if (turn === 1) {
            return Response.json({ error: { message: 'Tool use with function calling is unsupported' } }, { status: 400 });
        }
        if (turn === 2) {
            const [declaration] = request.tools.flatMap(tool => tool.functionDeclarations || []);
            return geminiReply([{ functionCall: { id: 'call1', name: declaration.name, args: {} } }]);
        }
        return Response.json({ error: { message: `Detailed remote error with ${TOKEN}` } }, { status: 500 });
    });
    await assert.rejects(reply('first@g.us', { catalog: ['search'] }, 'First group'), {
        message: 'Gemini could not complete the MCP reply.'
    });
    assert.deepEqual(requests[1].tools.map(tool => Object.keys(tool)[0]), ['functionDeclarations']);
    assert.equal(calls.filter(call => call.request.method === 'tools/call').length, 1);
    assert.equal(requests.length, 3);
});

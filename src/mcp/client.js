const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { bearerHeaders, redactSecrets } = require('./settings');

const CONNECT_TIMEOUT_MS = 15_000;
const TOOL_TIMEOUT_MS = 30_000;
const MAX_TOOL_LIST_PAGES = 20;
const MAX_TOOL_RESULT_CHARS = 24_000;

async function openConnection(connection, signal) {
    if (!connection.tools.length) return { status: 'failed' };
    if (!connection.token) return { status: 'needs-auth' };
    const endpoint = new URL(connection.url);
    const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: bearerHeaders(connection) },
        fetch: (url, init) => {
            if (String(url) !== endpoint.href) throw new Error('MCP endpoint changed.');
            const signals = [signal, init?.signal].filter(Boolean);
            if (init?.method === 'DELETE') signals.push(AbortSignal.timeout(1000));
            return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any(signals) });
        }
    });
    const client = new Client({ name: 'pelli', version: '1.0.0' });
    const requestOptions = { timeout: CONNECT_TIMEOUT_MS, signal };
    const close = async () => {
        await transport.terminateSession().catch(() => {});
        await client.close().catch(() => {});
    };

    try {
        await client.connect(transport, requestOptions);
        const tools = new Map();
        let cursor;
        let pages = 0;
        do {
            const result = await client.listTools({ cursor }, requestOptions);
            for (const tool of result.tools) {
                if (connection.tools.includes(tool.name)) tools.set(tool.name, tool);
            }
            cursor = result.nextCursor;
            pages++;
        } while (cursor && pages < MAX_TOOL_LIST_PAGES && tools.size < connection.tools.length);

        return {
            tools: [...tools.values()],
            async call(name, args) {
                if (!connection.tools.includes(name) || !tools.has(name)) {
                    return { error: 'This MCP tool is unavailable for this chat.' };
                }
                try {
                    const result = await client.callTool({ name, arguments: args }, undefined, {
                        timeout: TOOL_TIMEOUT_MS, signal
                    });
                    if (result.isError) return { error: 'The MCP tool returned an error.' };
                    const data = result.structuredContent ?? result.content
                        .filter(block => block.type === 'text').map(block => block.text).join('\n');
                    const text = typeof data === 'string' ? data : JSON.stringify(data);
                    const safe = redactSecrets(text);
                    return { content: safe.slice(0, MAX_TOOL_RESULT_CHARS), truncated: safe.length > MAX_TOOL_RESULT_CHARS };
                } catch {
                    return { error: 'The MCP tool request failed.' };
                }
            },
            close
        };
    } catch (error) {
        await close();
        return { status: [401, 403].includes(error.code) ? 'needs-auth' : 'failed' };
    }
}

async function testMcpConnection(connection) {
    const opened = await openConnection(connection, AbortSignal.timeout(CONNECT_TIMEOUT_MS));
    if (opened.status) return { status: opened.status, tools: [] };
    try {
        return { status: 'connected', tools: opened.tools.map(tool => tool.name) };
    } finally {
        await opened.close();
    }
}

module.exports = { openConnection, testMcpConnection };

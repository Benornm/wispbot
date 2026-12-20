const { test } = require('node:test');
const assert = require('node:assert/strict');
const { access } = require('node:fs/promises');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { callGeminiAPI, reinitializeGemini } = require('../src/ai/gemini');
const { callClaudeAPI, runClaude } = require('../src/ai/claude');
const { selectProvider } = require('../src/ai/providers');
const { claudeAuth } = require('../src/ai/claude-settings');
const { bearerHeaders, getConnections, resolveConnections, validateToolGrants } = require('../src/mcp/settings');

const env = {
    ANTHROPIC_API_KEY: 'fake-anthropic-key',
    PELLI_MCP_SERVERS: JSON.stringify({
        catalog: { url: 'https://catalog.example/mcp', tools: ['search', 'read'] },
        private: { url: 'https://private.example/mcp', tools: ['read'] },
        insecure: { url: 'http://internal.example/mcp', tools: ['read'] },
        embedded: { url: 'https://user:pass@host.example/mcp', tools: ['read'] }
    }),
    PELLI_MCP_TOKEN_CATALOG: 'fake-catalog-token',
    PELLI_MCP_TOKEN_PRIVATE: 'fake-private-token',
    CLAUDE_CODE_OAUTH_TOKEN: 'unrelated-oauth-token',
    GEMINI_API_KEY: 'unrelated-gemini-key'
};

function fakeSdk(events, capture = () => {}) {
    return async () => ({
        query: request => {
            capture(request);
            return {
                close() {},
                async *[Symbol.asyncIterator]() {
                    const { value } = await request.prompt.next();
                    request.sentMessage = value.message.content;
                    for (const event of events) yield event;
                }
            };
        }
    });
}

test('Claude and Gemini resolve independently and preserve the legacy Gemini entry point and model', () => {
    const config = { aiProvider: 'gemini', aiModel: 'gemini-default', imageDirectory: 'images' };
    const legacy = selectProvider({ group_id: 'old@g.us', ai_model: 'gemini-existing' }, config);
    assert.equal(legacy.call, callGeminiAPI);
    assert.deepEqual(legacy.config, { ...config, aiModel: 'gemini-existing', chatId: 'old@g.us', mcpToolGrants: {} });
    const claude = selectProvider({ group_id: 'new@g.us', ai_provider: 'claude', ai_model: 'gemini-existing' }, config);
    assert.equal(claude.call, callClaudeAPI);
    assert.equal(claude.config.aiModel, 'sonnet');
    assert.equal(claude.config.chatId, 'new@g.us');
    assert.equal(selectProvider({ ai_provider: 'gemini' }, { ...config, aiProvider: 'claude' }).call, callGeminiAPI);
    assert.throws(() => selectProvider({ ai_provider: 'constructor' }, config), /not implemented/);
});

test('an explicit Gemini chat keeps Gemini search, chat history, and usage handling', async t => {
    reinitializeGemini('fixture-gemini-key');
    const getModel = t.mock.method(GoogleGenerativeAI.prototype, 'getGenerativeModel', () => ({
        startChat: ({ history }) => {
            assert.equal(history[0].parts[0].text, 'Gemini persona');
            return {
                sendMessage: async parts => {
                    assert.match(parts[0].text, /Gemini group/);
                    return {
                        response: {
                            text: () => 'Gemini reply',
                            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8 }
                        }
                    };
                }
            };
        }
    }));
    const selected = selectProvider({ ai_provider: 'gemini', ai_model: 'gemini-2.5-pro' }, { aiProvider: 'claude' });
    const reply = await selected.call({
        groupName: 'Gemini group', senderId: '123@c.us', recentMessages: [], googleSearchEnabled: true
    }, selected.config, 'Gemini persona');
    assert.deepEqual(getModel.mock.calls[0].arguments[0], {
        model: 'gemini-2.5-pro', tools: [{ googleSearch: {} }, { urlContext: {} }]
    });
    assert.equal(reply.response, 'Gemini reply');
    assert.equal(reply.tokens.provider, 'google');
    assert.equal(reply.tokens.prompt_tokens, 20);
    assert.equal(reply.tokens.completion_tokens, 8);
});

test('MCP selection is an intersection of chat grants and approved server tools', () => {
    const connections = getConnections(env);
    assert.deepEqual([...connections.keys()], ['catalog', 'private']);
    assert.equal(validateToolGrants({ catalog: ['*'] }, connections), null);
    assert.equal(validateToolGrants({ unknown: ['read'] }, connections), null);
    assert.deepEqual(validateToolGrants({ catalog: ['search', 'search'] }, connections), { catalog: ['search'] });
    const grants = resolveConnections({ catalog: ['search', 'write'], private: [], unknown: ['read'] }, connections);
    assert.deepEqual([...grants.keys()], ['catalog']);
    assert.deepEqual(grants.get('catalog').tools, ['search']);
    assert.equal(bearerHeaders(grants.get('catalog')).Authorization, 'Bearer fake-catalog-token');
    assert.throws(() => resolveConnections({ catalog: ['search'] }, getConnections({ ...env, PELLI_MCP_TOKEN_CATALOG: '' })),
        /missing its Bearer secret/);
});

test('Claude starts fresh isolated sessions and a fail-closed hook checks tool name and provenance', async () => {
    const requests = [];
    const load = fakeSdk([{ type: 'result', subtype: 'success', result: 'reply fake-catalog-token', total_cost_usd: 0.01 }],
        request => requests.push(request));
    const first = await runClaude({
        chatId: 'first@g.us', model: 'sonnet', systemPrompt: 'First persona',
        input: 'First memory fake-anthropic-key',
        mcpServers: { catalog: { type: 'http', url: 'https://catalog.example/mcp', headers: bearerHeaders(getConnections(env).get('catalog')) } },
        allowedTools: ['mcp__catalog__search']
    }, load, env);
    await runClaude({
        chatId: 'second@g.us', model: 'haiku', systemPrompt: 'Second persona',
        input: 'Second memory', mcpServers: {}, allowedTools: []
    }, load, env);

    const [firstRequest, secondRequest] = requests;
    const { options } = firstRequest;
    assert.notEqual(options.sessionId, secondRequest.options.sessionId);
    assert.notEqual(options.cwd, secondRequest.options.cwd);
    assert.equal(options.persistSession, false);
    assert.equal(options.resume, undefined);
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.plugins, []);
    assert.deepEqual(options.skills, []);
    assert.equal(options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    assert.equal(options.env.GEMINI_API_KEY, undefined);
    assert.equal(options.systemPrompt, 'First persona');
    assert.equal(secondRequest.options.model, 'haiku');
    assert.equal(secondRequest.sentMessage, 'Second memory');
    assert.equal(firstRequest.sentMessage, 'First memory [redacted]');
    assert.equal(first.response, 'reply [redacted]');
    assert.equal(first.tokens.provider, 'claude');
    assert.equal(first.tokens.cost_usd, 0.01);
    await assert.rejects(access(options.cwd), { code: 'ENOENT' });

    const [guard] = options.hooks.PreToolUse;
    assert.equal(guard.onFailure, 'block');
    const [check] = guard.hooks;
    const mcp_server = { name: 'catalog', source: 'dynamic' };
    assert.equal((await check({
        tool_name: 'mcp__catalog__search', mcp_server
    })).hookSpecificOutput.permissionDecision, 'allow');
    for (const tool_name of ['Read', 'Bash', 'mcp__catalog__read', 'mcp__private__read']) {
        assert.equal((await check({ tool_name, mcp_server })).hookSpecificOutput.permissionDecision, 'deny');
    }
    const spoofed = await check({ tool_name: 'mcp__catalog__search', mcp_server: { ...mcp_server, source: 'user' } });
    assert.equal(spoofed.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal((await options.canUseTool('Read', {})).behavior, 'deny');
    const [checkOtherChat] = secondRequest.options.hooks.PreToolUse[0].hooks;
    assert.equal((await checkOtherChat({
        tool_name: 'mcp__catalog__search', mcp_server
    })).hookSpecificOutput.permissionDecision, 'deny');
});

test('personal auth is limited to the configured owner DM in local deployments', () => {
    const personal = { ...env, PELLI_CLAUDE_LOCAL_OWNER_DM: '123@c.us', PELLI_CLAUDE_LOCAL_PROFILE: '/local-profile' };
    assert.equal(claudeAuth('123@c.us', personal).mode, 'local');
    assert.equal(claudeAuth('123@g.us', personal).mode, 'api-key');
    assert.equal(claudeAuth('345@c.us', personal).mode, 'api-key');
    assert.equal(claudeAuth('123@c.us', { ...personal, NODE_ENV: 'production' }).mode, 'api-key');
    assert.equal(claudeAuth('123@g.us', { ...personal, PELLI_CLAUDE_LOCAL_OWNER_DM: '123@g.us' }).mode, 'api-key');
});

test('Claude failure details are sanitized and never returned as chat replies', async () => {
    const request = { chatId: 'group@g.us', model: 'sonnet', systemPrompt: 'Persona', input: 'hello',
        mcpServers: {}, allowedTools: [] };
    await assert.rejects(runClaude(request, fakeSdk([]), {}), /Configure ANTHROPIC_API_KEY/);
    const error = { type: 'assistant', error: 'authentication_failed', message: env.ANTHROPIC_API_KEY };
    await assert.rejects(runClaude(request, fakeSdk([error]), env), {
        message: 'Claude authentication failed. Check the Anthropic API key on the server.'
    });
    await assert.rejects(runClaude(request, async () => { throw new Error(env.ANTHROPIC_API_KEY); }, env), {
        message: 'Claude Agent SDK could not start or the connection failed.'
    });
});

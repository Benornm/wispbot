const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { processMessageHistory } = require('../message-processor');
const { prepareMessagesForClaude } = require('../phone-number-replacer');
const { claudeAuth } = require('./claude-settings');
const { bearerHeaders, redactSecrets, resolveConnections } = require('../mcp/settings');

const AUTH_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed']);
const DENIED = 'This tool is unavailable for this agent.';

async function withClaudeQuery({ chatId, model, systemPrompt, mcpServers, allowedTools, input, timeout }, useQuery,
    loadSdk = () => import('@anthropic-ai/claude-agent-sdk'), env = process.env) {
    const auth = claudeAuth(chatId, env);
    if (auth.error) throw new Error(auth.error);

    let cwd;
    let query;
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeout);
    const permitted = new Set(allowedTools);

    try {
        cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'pelli-claude-'));
        const { query: startQuery } = await loadSdk();
        const childEnv = {
            PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
            HOME: cwd,
            USERPROFILE: cwd,
            CLAUDE_CONFIG_DIR: auth.profile || path.join(cwd, 'config'),
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
            ENABLE_TOOL_SEARCH: 'false',
            DISABLE_TELEMETRY: '1',
            DISABLE_ERROR_REPORTING: '1',
            DISABLE_NONESSENTIAL_MODEL_CALLS: '1'
        };
        if (auth.mode === 'api-key') childEnv.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY.trim();

        const prompt = (async function* () {
            if (input !== undefined) {
                yield { type: 'user', message: { role: 'user', content: input },
                    parent_tool_use_id: null, session_id: '' };
            }
            // Keep the transport available for status calls and permission hooks.
            if (!abortController.signal.aborted) {
                await new Promise(resolve => abortController.signal.addEventListener('abort', resolve, { once: true }));
            }
        })();

        query = startQuery({
            prompt,
            options: {
                cwd, model, systemPrompt, mcpServers, abortController,
                env: childEnv,
                sessionId: randomUUID(),
                persistSession: false,
                settingSources: [],
                strictMcpConfig: true,
                tools: [],
                skills: [],
                plugins: [],
                permissionMode: 'default',
                maxTurns: 8,
                stderr: () => {},
                canUseTool: async () => ({ behavior: 'deny', message: DENIED }),
                hooks: {
                    PreToolUse: [{
                        onFailure: 'block',
                        hooks: [async ({ tool_name, mcp_server }) => {
                            const allowed = permitted.has(tool_name) && mcp_server?.source === 'dynamic' &&
                                tool_name.startsWith(`mcp__${mcp_server.name}__`);
                            return {
                                hookSpecificOutput: {
                                    hookEventName: 'PreToolUse',
                                    permissionDecision: allowed ? 'allow' : 'deny',
                                    ...(allowed ? {} : { permissionDecisionReason: DENIED })
                                }
                            };
                        }]
                    }]
                }
            }
        });

        const result = await useQuery(query, auth, abortController.signal);
        if (abortController.signal.aborted) throw new Error();
        return result;
    } catch {
        throw new Error(abortController.signal.aborted
            ? 'Claude Agent SDK request timed out.'
            : 'Claude Agent SDK could not start or the connection failed.');
    } finally {
        clearTimeout(timer);
        abortController.abort();
        try {
            query?.close();
        } catch {
            // SDK shutdown diagnostics can contain connection details.
        } finally {
            if (cwd) await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
        }
    }
}

function authFailure(auth) {
    return auth.mode === 'local'
        ? 'Claude authentication failed. Sign in to the configured local profile with Claude Code.'
        : 'Claude authentication failed. Check the Anthropic API key on the server.';
}

async function runClaude({ chatId, model, systemPrompt, input, mcpServers, allowedTools }, loadSdk, env = process.env) {
    const result = await withClaudeQuery({
        chatId, model, mcpServers, allowedTools, timeout: 90_000,
        systemPrompt: redactSecrets(systemPrompt, env),
        input: redactSecrets(input, env)
    }, async (query, auth) => {
        for await (const event of query) {
            if (event.type === 'assistant' && AUTH_ERRORS.has(event.error)) return { error: authFailure(auth) };
            if (event.type === 'assistant' && event.error === 'rate_limit') return { error: 'Claude rate limit reached.' };
            if (event.type === 'assistant' && event.error === 'model_not_found') {
                return { error: 'The selected Claude model is unavailable.' };
            }
            if (event.type !== 'result') continue;
            if (event.subtype !== 'success' || event.is_error || !event.result?.trim()) break;
            return {
                response: redactSecrets(event.result, env),
                tokens: {
                    prompt_tokens: event.usage?.input_tokens || 0,
                    completion_tokens: event.usage?.output_tokens || 0,
                    cached_tokens: event.usage?.cache_read_input_tokens || 0,
                    cost_usd: event.total_cost_usd || 0,
                    provider: 'claude'
                }
            };
        }
        return { error: 'Claude did not return a usable reply.' };
    }, loadSdk, env);
    if (result.error) throw new Error(result.error);
    return result;
}

function claudeMcpOptions(grants) {
    const mcpServers = Object.create(null);
    const allowedTools = [];
    for (const [name, connection] of resolveConnections(grants)) {
        mcpServers[name] = {
            type: 'http', url: connection.url, headers: bearerHeaders(connection), alwaysLoad: true
        };
        allowedTools.push(...connection.tools.map(tool => `mcp__${name}__${tool}`));
    }
    return { mcpServers, allowedTools };
}

async function callClaudeAPI(context, config, systemPrompt) {
    const transcript = prepareMessagesForClaude(processMessageHistory(context.recentMessages, config));
    const input = JSON.stringify({
        chat: context.groupName,
        context: context.groupCustomContext,
        memory: context.groupMemories,
        transcript,
        currentMessage: context.currentMessage
    });
    return runClaude({
        chatId: config.chatId,
        model: config.aiModel,
        systemPrompt,
        input,
        ...claudeMcpOptions(config.mcpToolGrants)
    });
}

async function testClaudeAuth(chatId, model) {
    await runClaude({
        chatId, model, mcpServers: {}, allowedTools: [],
        systemPrompt: 'This is a connectivity test. Reply with OK.',
        input: 'Check connection.'
    });
}

module.exports = { callClaudeAPI, runClaude, testClaudeAuth };

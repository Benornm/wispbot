const { calculateCost } = require('../pricing-config');
const { openConnection } = require('../mcp/client');
const { redactSecrets } = require('../mcp/settings');

const MAX_TOOL_CALLS = 8;
const REPLY_TIMEOUT_MS = 90_000;

async function generateGeminiMcpReply(model, modelName, history, message, builtInTools, connections) {
    const signal = AbortSignal.timeout(REPLY_TIMEOUT_MS);
    const sessions = [];
    const tools = new Map();

    try {
        for (const [serverName, connection] of connections) {
            const session = await openConnection(connection, signal);
            if (session.status === 'needs-auth') throw new Error('MCP server rejected its Bearer authentication.');
            if (session.status) throw new Error('A permitted MCP server could not connect.');
            sessions.push(session);
            for (const { name, description, inputSchema } of session.tools) {
                const parameters = JSON.stringify(inputSchema);
                if (parameters !== redactSecrets(parameters)) continue;
                // The ordinal keeps aliases unique after applying Gemini's name constraints.
                const alias = `mcp_${tools.size + 1}_${serverName}_${name}`.replaceAll('-', '_').slice(0, 64);
                tools.set(alias, {
                    name, session,
                    declaration: { name: alias, description: redactSecrets(description || name), parametersJsonSchema: inputSchema }
                });
            }
        }

        const declarations = [...tools.values()].map(tool => tool.declaration);
        const functionTools = declarations.length ? [{ functionDeclarations: declarations }] : [];
        let requestTools = [...builtInTools, ...functionTools];
        const contents = [...history, { role: 'user', parts: message }].map(content => ({
            ...content,
            parts: content.parts.map(part => typeof part.text === 'string'
                ? { ...part, text: redactSecrets(part.text) }
                : part)
        }));
        const tokens = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, provider: 'google' };
        const seenIds = new Set();
        let remaining = MAX_TOOL_CALLS;

        async function send() {
            const result = await model.generateContent({
                contents, tools: requestTools, generationConfig: { maxOutputTokens: 16000 }
            }, { signal });
            return result.response;
        }

        let response;
        try {
            response = await send();
        } catch (error) {
            // Some model/API combinations reject grounding with custom functions.
            // Only retry this explicit rejection, before any tools have run.
            if (error.status !== 400 || !builtInTools.length || !functionTools.length ||
                !/tool use with function calling is unsupported/i.test(error.message)) throw error;
            requestTools = functionTools;
            response = await send();
        }

        for (;;) {
            const usage = response.usageMetadata || {};
            tokens.prompt_tokens += usage.promptTokenCount || 0;
            tokens.completion_tokens += (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
            tokens.cached_tokens += usage.cachedContentTokenCount || 0;

            const content = response.candidates?.[0]?.content;
            const parts = content?.parts || [];
            const calls = parts.flatMap(part => part.functionCall ? [part.functionCall] : []);
            if (!calls.length) {
                const reply = parts.filter(part => !part.thought && typeof part.text === 'string')
                    .map(part => part.text).join('');
                if (!reply.trim()) throw new Error('Gemini returned no reply.');
                tokens.cost_usd = calculateCost('google', modelName, tokens.prompt_tokens,
                    tokens.completion_tokens, tokens.cached_tokens);
                return { response: redactSecrets(reply), tokens };
            }

            if (calls.length > remaining) throw new Error('Gemini exceeded the MCP tool call limit.');
            remaining -= calls.length;
            // Keep the original model parts intact, including any Gemini thought signatures.
            contents.push({ ...content, role: 'model' });
            const results = [];
            for (const { id, name, args } of calls) {
                const tool = tools.get(name);
                let result = { error: 'This MCP tool is unavailable for this chat.' };
                if (tool && !(id && seenIds.has(id)) && (!args || (typeof args === 'object' && !Array.isArray(args)))) {
                    if (id) seenIds.add(id);
                    result = await tool.session.call(tool.name, args || {});
                }
                results.push({ functionResponse: { ...(id ? { id } : {}), name, response: result } });
            }
            contents.push({ role: 'user', parts: results });
            response = await send();
        }
    } catch (error) {
        // SDK errors can include request content, remote errors, or tool data.
        const safeErrors = new Set([
            'MCP server rejected its Bearer authentication.', 'A permitted MCP server could not connect.',
            'Gemini returned no reply.', 'Gemini exceeded the MCP tool call limit.'
        ]);
        if (safeErrors.has(error.message)) throw error;
        if (error.status === 429) throw new Error('Gemini rate limit reached.');
        if (signal.aborted) throw new Error('Gemini MCP reply timed out.');
        throw new Error('Gemini could not complete the MCP reply.');
    } finally {
        await Promise.all(sessions.map(session => session.close()));
    }
}

module.exports = { generateGeminiMcpReply };

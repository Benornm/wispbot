const { callGeminiAPI } = require('./gemini');
const { callClaudeAPI } = require('./claude');
const { DEFAULT_CLAUDE_MODEL } = require('./claude-settings');
const { readToolGrants } = require('../mcp/settings');

const providers = new Map([
    ['gemini', callGeminiAPI],
    ['claude', callClaudeAPI]
]);

function selectProvider(group, config) {
    const provider = group.ai_provider || config.aiProvider || 'gemini';
    const call = providers.get(provider);
    if (!call) throw new Error('AI provider is not implemented.');
    const aiModel = provider === 'claude'
        ? group.claude_model || DEFAULT_CLAUDE_MODEL
        : group.ai_model || config.aiModel;
    return {
        provider,
        call,
        config: {
            ...config, aiModel, chatId: group.group_id,
            mcpToolGrants: readToolGrants(group.claude_mcp_tools)
        }
    };
}

module.exports = { selectProvider };

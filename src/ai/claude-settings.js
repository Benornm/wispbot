const path = require('node:path');

const DEFAULT_CLAUDE_MODEL = 'sonnet';
function claudeAuth(chatId, env = process.env) {
    const profile = env.PELLI_CLAUDE_LOCAL_PROFILE;
    const owner = env.PELLI_CLAUDE_LOCAL_OWNER_DM;
    if (env.NODE_ENV !== 'production' && /^\d+@(?:c\.us|lid)$/.test(owner || '') && chatId === owner && profile) {
        if (!path.isAbsolute(profile)) {
            return { mode: 'local', error: 'Set PELLI_CLAUDE_LOCAL_PROFILE to an absolute path.' };
        }
        return { mode: 'local', profile };
    }
    if (env.ANTHROPIC_API_KEY?.trim()) return { mode: 'api-key' };
    return { mode: 'api-key', error: 'Configure ANTHROPIC_API_KEY on the server.' };
}

module.exports = { DEFAULT_CLAUDE_MODEL, claudeAuth };

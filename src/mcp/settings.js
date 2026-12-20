const SERVER_NAME = /^[a-z][a-z0-9-]{0,47}$/;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,128}$/;

function getConnections(env = process.env) {
    let catalog;
    try {
        catalog = JSON.parse(env.PELLI_MCP_SERVERS || '{}');
    } catch {
        return new Map();
    }
    if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return new Map();

    const connections = new Map();
    for (const [name, entry] of Object.entries(catalog)) {
        if (!SERVER_NAME.test(name) || typeof entry?.url !== 'string' || !Array.isArray(entry.tools)) continue;
        let url;
        try {
            url = new URL(entry.url);
        } catch {
            continue;
        }
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) continue;
        const token = env[`PELLI_MCP_TOKEN_${name.toUpperCase().replaceAll('-', '_')}`];
        const tools = [...new Set(entry.tools.filter(tool => typeof tool === 'string' && TOOL_NAME.test(tool)))];
        connections.set(name, {
            url: url.href,
            token: typeof token === 'string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(token) ? token : null,
            tools
        });
    }
    return connections;
}

function validateToolGrants(grants, connections = getConnections()) {
    if (!grants || typeof grants !== 'object' || Array.isArray(grants)) return null;
    const entries = Object.entries(grants);
    if (entries.length > 20) return null;
    for (const [name, tools] of entries) {
        const connection = connections.get(name);
        if (!connection || !Array.isArray(tools) || tools.length > 100 ||
            tools.some(tool => !connection.tools.includes(tool))) return null;
    }
    return Object.fromEntries(entries.map(([name, tools]) => [name, [...new Set(tools)]]));
}

function readToolGrants(raw) {
    try {
        const grants = JSON.parse(raw);
        return grants && typeof grants === 'object' && !Array.isArray(grants) ? grants : {};
    } catch {
        return {};
    }
}

function resolveConnections(grants, connections = getConnections()) {
    const permitted = new Map();
    for (const [name, connection] of connections) {
        if (!grants || !Object.hasOwn(grants, name) || !Array.isArray(grants[name])) continue;
        const tools = connection.tools.filter(tool => grants[name].includes(tool));
        if (!tools.length) continue;
        if (!connection.token) throw new Error('A permitted MCP connection is missing its Bearer secret.');
        permitted.set(name, { ...connection, tools });
    }
    return permitted;
}

function bearerHeaders(connection) {
    return { Authorization: `Bearer ${connection.token}` };
}

function redactSecrets(text, env = process.env) {
    const secrets = Object.entries(env)
        .filter(([key, value]) => value && (key === 'ANTHROPIC_API_KEY' || key === 'GEMINI_API_KEY' ||
            key.startsWith('PELLI_MCP_TOKEN_')))
        .map(([, value]) => value.trim()).filter(Boolean).sort((a, b) => b.length - a.length);
    return secrets.reduce((safe, secret) => safe.replaceAll(secret, '[redacted]'), text);
}

module.exports = {
    getConnections, validateToolGrants, readToolGrants, resolveConnections, bearerHeaders, redactSecrets
};

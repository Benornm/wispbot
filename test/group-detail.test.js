const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const ejs = require('ejs');

const template = path.join(__dirname, '../src/admin/views/group-detail.ejs');
const groupDetail = {
    group: { group_id: '123@g.us', group_name: 'Test group' },
    basePath: '', csrfToken: '', botConnected: false,
    personas: ['default'], models: {}, context: '', memories: '',
    defaultHistoryLimit: '20', defaultDebounceSeconds: 300, defaultMessageThreshold: 20,
    backgroundGlobalEnabled: false, defaultActiveListeningThrottle: 15,
    defaultActiveListeningContextCount: 15, defaultAlSendAudio: '0', defaultAlSendImages: '0',
    defaultAlAudioCount: '3', defaultAlImageCount: '3',
    defaultAudioHistoryCount: '1', defaultAudioDurationCap: '900',
    defaultImageHistoryCount: '1', defaultTtsTriggerMode: 'tag', ttsTrigger: '$audio'
};

test('group settings render when a running server predates the Reply Agent route', async () => {
    const html = await ejs.renderFile(template, groupDetail);
    assert.match(html, /Restart Pelli to load Reply Agent settings/);
    assert.match(html, /id="select-model"/);
    assert.doesNotMatch(html, /id="group-agent-form"/);
});

test('the current route data renders the Gemini Reply Agent and MCP controls', async () => {
    const html = await ejs.renderFile(template, {
        ...groupDetail,
        aiProvider: 'gemini', claudeModel: 'sonnet', claudeAuthStatus: { mode: 'api-key' },
        mcpConnections: [{ name: 'example', tools: ['list'], hasSecret: true }],
        mcpGrants: { example: ['list'] }
    });
    assert.match(html, /id="group-agent-form"/);
    assert.match(html, /value="gemini" selected/);
    assert.match(html, /data-mcp-server="example" value="list"\s+checked/);
});

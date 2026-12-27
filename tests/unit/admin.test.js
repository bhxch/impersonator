const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs');
const path = require('path');
const admin = require('../../src/admin');
const peakMod = require('../../src/peak');

describe('maskTokenForDisplay', () => {
    it('空值返回 null（页面标注"未配置"）', () => {
        assert.equal(admin.maskTokenForDisplay(undefined), null);
        assert.equal(admin.maskTokenForDisplay(''), null);
    });

    it('纯空白串返回 null', () => {
        assert.equal(admin.maskTokenForDisplay('   '), null);
    });

    it('普通长 token 前4 + ... + 后4', () => {
        assert.equal(admin.maskTokenForDisplay('sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('短 token（3~8）前2 + ...', () => {
        assert.equal(admin.maskTokenForDisplay('abcdef12'), 'ab...');
        assert.equal(admin.maskTokenForDisplay('abc'), 'ab...');
    });

    it('极短 token（≤2）整体掩码，不回显任何原字符', () => {
        assert.equal(admin.maskTokenForDisplay('k'), '***');
        assert.equal(admin.maskTokenForDisplay('ab'), '***');
    });

    it('掩码结果绝不包含完整原值（不变式，覆盖各长度与形态）', () => {
        const samples = ['k', 'ab', 'abc', 'abcdef12', 'sk-abcdefgh12345678',
            'eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.qQQzy8vBxT123456',
            'ab...', '**', '***', 'a.b.c'];
        for (const t of samples) {
            const masked = admin.maskTokenForDisplay(t);
            assert.ok(!masked.includes(t), `掩码泄漏完整值: ${t} -> ${masked}`);
        }
    });

    it('剥离 Bearer 前缀后再掩码', () => {
        assert.equal(admin.maskTokenForDisplay('Bearer sk-abcdefgh12345678'), 'sk-a...5678');
    });

    it('JWT 三段式保留 header 段与尾段末4位，payload 整段掩码', () => {
        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.qQQzy8vBxT123456';
        assert.equal(admin.maskTokenForDisplay(jwt), 'eyJhbGciOiJIUzI1NiJ9.***.3456');
    });

    it('合法完整值绝不出现在掩码中', () => {
        const t = 'sk-verysecretvalue123456';
        const masked = admin.maskTokenForDisplay(t);
        assert.ok(!masked.includes('verysecret'));
        assert.equal(masked, 'sk-v...3456');
    });
});

describe('JWT session', () => {
    const PASSWORD = 'test-pass-123';

    it('签发后可校验通过，且为三段式 JWT', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(token.split('.').length, 3);
        assert.equal(admin.verifySession(token, PASSWORD), true);
    });

    it('错误口令签发的 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(admin.verifySession(token, 'wrong'), false);
    });

    it('篡改 payload 校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        const [h, p, s] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ iat: 1, exp: 9999999999 })).toString('base64url');
        assert.equal(admin.verifySession(`${h}.${forged}.${s}`, PASSWORD), false);
    });

    it('过期 token 校验失败', () => {
        const token = admin.issueSession(PASSWORD, -10); // exp 在过去
        assert.equal(admin.verifySession(token, PASSWORD), false);
    });

    it('缺失/畸形 token 校验失败', () => {
        assert.equal(admin.verifySession(undefined, PASSWORD), false);
        assert.equal(admin.verifySession('abc', PASSWORD), false);
        assert.equal(admin.verifySession('a.b.c', PASSWORD), false);
    });

    it('四段 token 校验失败（回归锁定：先检查段数）', () => {
        const token = admin.issueSession(PASSWORD);
        assert.equal(admin.verifySession(token + '.EXTRA', PASSWORD), false);
    });

    it('篡改签名段校验失败', () => {
        const token = admin.issueSession(PASSWORD);
        const [h, p, s] = token.split('.');
        const forgedSig = s.slice(0, -1) + (s.endsWith('A') ? 'B' : 'A');
        assert.equal(admin.verifySession(`${h}.${p}.${forgedSig}`, PASSWORD), false);
    });

    it('ttlSec=0 签发的 token 立即校验失败（exp==now 严格大于语义）', () => {
        const token = admin.issueSession(PASSWORD, 0);
        assert.equal(admin.verifySession(token, PASSWORD), false);
    });
});

describe('sudo 会话', () => {
    it('签发/验签/过期/换口令失效', () => {
        const t = admin.issueSudo('sp1', 2);
        assert.equal(admin.verifySudo(t, 'sp1'), true);
        assert.equal(admin.verifySudo(t, 'sp2'), false);      // 换口令失效
        assert.equal(admin.verifySudo(t.replace(/.$/, 'x'), 'sp1'), false); // 篡改
        const expired = admin.issueSudo('sp1', -1);
        assert.equal(admin.verifySudo(expired, 'sp1'), false);
    });
    it('缺 sudo 标记的合法签名 token 被拒（手签锁定 payload 附加条件）', () => {
        // 按 sudo 密钥域手工签发无 sudo 字段的 payload：验签可通过，缺标记必须拒绝
        const key = crypto.createHash('sha256').update('impersonator-sudo:sp1').digest();
        const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
        const now = Math.floor(Date.now() / 1000);
        const p = Buffer.from(JSON.stringify({ iat: now, exp: now + 60 })).toString('base64url');
        const s = crypto.createHmac('sha256', key).update(`${h}.${p}`).digest('base64url');
        assert.equal(admin.verifySudo(`${h}.${p}.${s}`, 'sp1'), false);
        assert.equal(admin.sudoPayload(`${h}.${p}.${s}`, 'sp1'), null);
    });
    it('与 admin 会话密钥域隔离: admin token 不能过 sudo 验证', () => {
        const at = admin.issueSession('sp1', 60);
        assert.equal(admin.verifySudo(at, 'sp1'), false);
    });
    it('反向隔离: sudo token 不能过 admin 会话验证', () => {
        const st = admin.issueSudo('sp1', 60);
        assert.equal(admin.verifySession(st, 'sp1'), false);
    });
});

describe('buildSanitizedConfig', () => {
    const BACKENDS = {
        'fixed-key': { target: 'https://api.example.com/v1', apiKey: 'sk-backend-secret-9999', protocol: 'openai', maxRetryAfter: 1, _hostname: 'api.example.com' },
        'pass': { target: 'https://openrouter.ai/api/v1', protocol: 'openai' },
    };
    const ENDPOINTS = [{
        path: '/glm', default_backend: 'pass', protocol: 'anthropic-compat',
        stripPathPrefix: true, responseModel: 'requested', maxRetryAfter: 5,
        inboundBearer: 'inbound-bearer-secret-12345', inboundApiKey: 'k',
        mappings: [{ pattern: 'opus', target_backend: 'fixed-key', target_model: 'glm-5.3-flash', regex: /opus/ }],
    }];

    it('三类 token 全部掩码，完整值不出现', () => {
        const out = JSON.stringify(admin.buildSanitizedConfig(BACKENDS, ENDPOINTS));
        assert.ok(!out.includes('sk-backend-secret-9999'));
        assert.ok(!out.includes('inbound-bearer-secret-12345'));
        // 短 token（'k'）同样不得原样出现：断言针对完整值本身，而非 JSON 引号形态
        assert.ok(!out.includes('"k"'));
        assert.ok(!out.includes('k...'), `短 token 完整值泄漏: ${out}`);
    });

    it('后端字段白名单输出，内部字段（_hostname 等）不外泄', () => {
        const b = admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).backends['fixed-key'];
        assert.deepEqual(Object.keys(b).sort(), ['apiKey', 'maxRetryAfter', 'peak', 'protocol', 'target']);
        assert.equal(b.apiKey, 'sk-b...9999');
        assert.equal(b.maxRetryAfter, 1);
        assert.equal(admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).backends['pass'].apiKey, null); // 透传模式
    });

    it('backend.target 内嵌凭据被剥离，完整口令不出现在输出中', () => {
        const credBackends = { cred: { target: 'https://user:secret-pass@host.example.com/api', protocol: 'openai' } };
        const out = admin.buildSanitizedConfig(credBackends, []);
        assert.equal(out.backends.cred.target, 'https://host.example.com/api');
        assert.ok(!JSON.stringify(out).includes('secret-pass'), 'userinfo 口令不得出现在脱敏输出');

        // 无凭据时原样保留（含端口/路径/query）
        const plain = { p: { target: 'https://host.example.com:8443/api?x=1' } };
        assert.equal(
            admin.buildSanitizedConfig(plain, []).backends.p.target,
            'https://host.example.com:8443/api?x=1'
        );
    });

    it('端点字段与 mappings 明文展示（pattern 非敏感）', () => {
        const ep = admin.buildSanitizedConfig(BACKENDS, ENDPOINTS).endpoints[0];
        assert.equal(ep.path, '/glm');
        assert.equal(ep.inboundBearer, 'inbo...2345'); // 前4+后4（既有掩码规则）
        assert.equal(ep.inboundApiKey, '***'); // 短值（≤2 字符）：整体掩码，不回显原字符
        assert.equal(ep.maxRetryAfter, 5); // 端点级 maxRetryAfter 进白名单
        assert.deepEqual(ep.mappings, [{ pattern: 'opus', target_backend: 'fixed-key', target_model: 'glm-5.3-flash', target_protocol: null, peak: null, disabled: false }]);
    });

    it('disabled 字段按布尔回显（缺省 false、true 原样）', () => {
        const eps = [
            { path: '/off', protocol: 'passthrough', disabled: true, mappings: [{ pattern: 'p', disabled: true, regex: /p/ }] },
            { path: '/on', protocol: 'passthrough' },
        ];
        const out = admin.buildSanitizedConfig(BACKENDS, eps).endpoints;
        assert.equal(out[0].disabled, true);
        assert.equal(out[0].mappings[0].disabled, true);
        assert.equal(out[1].disabled, false);
    });

    it('端点别名与映射协议覆盖字段输出', () => {
        const eps = [
            { path: '/real', default_backend: 'pass', protocol: 'passthrough', mappings: [] },
            { path: '/door', alias_target: '/real', stripPathPrefix: true },
        ];
        const out = admin.buildSanitizedConfig(BACKENDS, eps).endpoints;
        assert.equal(out[1].alias_target, '/real');
        assert.equal(out[0].alias_target, null);
        const ep = admin.buildSanitizedConfig(BACKENDS, [{
            path: '/m', default_backend: 'pass', protocol: 'anthropic-compat',
            mappings: [{ pattern: 'p', target_backend: 'pass', target_protocol: 'openai-responses', regex: /p/ }],
        }]).endpoints[0];
        assert.equal(ep.mappings[0].target_protocol, 'openai-responses');
    });
});

describe('resolveMapping', () => {
    it('跳过 disabled 映射，继续命中后续启用映射；无启用命中返回 null', () => {
        const ep = { mappings: [
            { pattern: '^m-', disabled: true, regex: /^m-/ },
            { pattern: 'm', target_model: 'second', regex: /m/ },
            { pattern: '^gone$', disabled: true, regex: /^gone$/ },
        ] };
        assert.equal(admin.resolveMapping(ep, 'm-1').target_model, 'second');
        assert.equal(admin.resolveMapping(ep, 'gone'), null);
    });
});

describe('resolvePlayground', () => {
    const BACKENDS = {
        'glm-b': { target: 'https://newapi.example.com', protocol: 'openai' },
        'ds-b': { target: 'https://ds.example.com/v1', protocol: 'anthropic' },
        'resp-b': { target: 'https://gw.example/v1', protocol: 'openai-responses' },
    };
    const ENDPOINTS = [
        { path: '/glm', default_backend: 'glm-b', protocol: 'anthropic-compat',
          mappings: [{ pattern: 'opus|sonnet', target_backend: 'glm-b', target_model: 'glm-5.3-flash', regex: /opus|sonnet/ }] },
        { path: '/ds', default_backend: 'ds-b', protocol: 'anthropic-compat',
          mappings: [{ pattern: 'opus', target_backend: 'ds-b', regex: /opus/ }] }, // 无 target_model
        { path: '/resp', default_backend: 'resp-b', protocol: 'anthropic-compat', mappings: [] },
    ];
    // 注：真实服务中 m.regex 由主文件预编译；单测直接手工构造。resolvePlayground 不依赖 regex 之外的字段。

    it('端点不存在返回错误码', () => {
        assert.equal(admin.resolvePlayground(BACKENDS, ENDPOINTS, '/nope', 'opus').error, 'ENDPOINT_NOT_FOUND');
    });

    it('命中映射：返回 pattern、目标后端、映射后模型名', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', 'claude-opus-4');
        assert.equal(r.matched, true);
        assert.equal(r.pattern, 'opus|sonnet');
        assert.equal(r.targetBackendId, 'glm-b');
        assert.equal(r.finalModel, 'glm-5.3-flash');
        assert.equal(r.protocolConversion, true); // anthropic 入口 + openai 后端
        assert.equal(r.conversionTarget, 'chat');
        assert.equal(r.backendTarget, 'https://newapi.example.com');
    });

    it('anthropic 入口 + openai-responses 后端：protocolConversion true 且 conversionTarget=responses', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/resp', 'gpt-5');
        assert.equal(r.matched, false);
        assert.equal(r.targetBackendId, 'resp-b');
        assert.equal(r.protocolConversion, true);
        assert.equal(r.conversionTarget, 'responses');
    });

    it('非 anthropic-compat 入口 + openai-responses 后端：不触发协议转换', () => {
        const localEndpoints = [{
            path: '/pass', default_backend: 'resp-b', protocol: 'passthrough', mappings: [],
        }];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/pass', 'gpt-5');
        assert.equal(r.targetBackendId, 'resp-b');
        assert.equal(r.protocolConversion, false);
        assert.equal(r.conversionTarget, null);
    });

    it('未命中映射：走 default_backend，模型名原样', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', 'glm-5.3-flash');
        assert.equal(r.matched, false);
        assert.equal(r.targetBackendId, 'glm-b');
        assert.equal(r.finalModel, 'glm-5.3-flash');
    });

    it('命中但无 target_model：模型名保留原名', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/ds', 'claude-opus-4');
        assert.equal(r.matched, true);
        assert.equal(r.finalModel, 'claude-opus-4');
        assert.equal(r.protocolConversion, false); // anthropic 入口 + anthropic 后端
        assert.equal(r.conversionTarget, null);
    });

    it('模型名为空时按空处理（与代理行为一致：不命中映射）', () => {
        const r = admin.resolvePlayground(BACKENDS, ENDPOINTS, '/glm', '');
        assert.equal(r.matched, false);
    });

    it('映射 target_backend 指向不存在后端：backendExists=false 不抛异常', () => {
        const localEndpoints = [{
            path: '/ghost', default_backend: 'glm-b', protocol: 'openai',
            mappings: [{ pattern: 'opus', target_backend: 'no-such-backend', regex: /opus/ }],
        }];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/ghost', 'claude-opus-4');
        assert.equal(r.backendExists, false);
        assert.equal(r.backendTarget, null);
        assert.equal(r.targetBackendId, 'no-such-backend');
    });

    it('target_backend 为原型链属性名时不误命中 Object.prototype', () => {
        // 回归锁定：BACKENDS 来自 JSON.parse，直接下标会取到 Object.prototype.constructor
        const localEndpoints = [{
            path: '/proto', default_backend: 'constructor', protocol: 'anthropic-compat',
            mappings: [],
        }];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/proto', 'some-model');
        assert.equal(r.backendExists, false, 'constructor 不是配置的后端');
        assert.equal(r.backendTarget, null);
        assert.equal(r.protocolConversion, false, '后端不存在时不得误报协议转换');
        assert.equal(r.conversionTarget, null);
    });

    it('peakCtx 判定：blocked 带命中层 label；赦免放行带 exemptUntil；下探 backend 层 label 取后端 id', () => {
        // _peak 为 parsePeakConfig 形态（windows 为分钟数）；nowMs 的 UTC 分钟为 906，
        // 全日窗 [{0,1440}] 恒在窗、窗 [100,101] 恒段外
        const PEAK_DAY = { tz: null, windows: [{ startMin: 0, endMin: 1440 }], windowsRaw: [] };
        const PEAK_OFF = { tz: null, windows: [{ startMin: 100, endMin: 101 }], windowsRaw: [] };
        const peakBackends = { 'glm-b': { target: 'x', protocol: 'openai', _peak: PEAK_OFF } };
        const epWith = (mapPeak) => [{
            path: '/glm', default_backend: 'glm-b', protocol: 'openai', _peak: null,
            mappings: [{ pattern: 'opus', target_backend: 'glm-b', target_model: null, regex: /opus/, _peak: mapPeak }],
        }];
        const exempt = new Map();
        const ctx = { exemptLookup: k => exempt.get(k) || 0, nowMs: 1750000000000 };

        // 映射层全日窗：细层命中，blocked=true 且 label 为映射展示名
        const blocked = admin.resolvePlayground(peakBackends, epWith(PEAK_DAY), '/glm', 'claude-opus-4', ctx);
        assert.equal(blocked.peak.blocked, true);
        assert.equal(blocked.peak.level, 'mapping');
        assert.equal(blocked.peak.label, '/glm :: opus'); // label 按命中层 key 回查 candidates 补齐
        assert.equal(blocked.peak.key, 'm:/glm::opus');

        // 赦免映射层后放行（backend 层段外不再下探命中）：blocked=false 带赦免截止
        exempt.set('m:/glm::opus', ctx.nowMs + 60000);
        const passed = admin.resolvePlayground(peakBackends, epWith(PEAK_DAY), '/glm', 'claude-opus-4', ctx);
        assert.equal(passed.peak.blocked, false);
        assert.equal(passed.peak.label, '/glm :: opus');
        assert.equal(passed.peak.exemptUntil, ctx.nowMs + 60000);

        // 映射无 peak 时细层跳过，判定落在 backend 层：label 取后端 id
        const dayBackends = { 'glm-b': { target: 'x', protocol: 'openai', _peak: PEAK_DAY } };
        const r2 = admin.resolvePlayground(dayBackends, epWith(null), '/glm', 'claude-opus-4', ctx);
        assert.equal(r2.peak.blocked, true);
        assert.equal(r2.peak.level, 'backend');
        assert.equal(r2.peak.label, 'glm-b');
    });

    it('endpoint 层候选 label 为纯 ep.path（无 :: 后缀），三形态并列锁定', () => {
        // 映射/后端均无 peak 时判定落在 endpoint 层：label 不得带映射形态的 ' :: ' 分隔
        const PEAK_DAY = { tz: null, windows: [{ startMin: 0, endMin: 1440 }], windowsRaw: [] };
        const endpoints = [{
            path: '/glm', default_backend: 'glm-b', protocol: 'openai', _peak: PEAK_DAY,
            mappings: [{ pattern: 'opus', target_backend: 'glm-b', target_model: null, regex: /opus/, _peak: null }],
        }];
        const ctx = { exemptLookup: () => 0, nowMs: 1750000000000 };
        const r = admin.resolvePlayground({ 'glm-b': { target: 'x', protocol: 'openai', _peak: null } },
            endpoints, '/glm', 'claude-opus-4', ctx);
        assert.equal(r.peak.blocked, true);
        assert.equal(r.peak.level, 'endpoint');
        assert.equal(r.peak.label, '/glm');
        assert.ok(!r.peak.label.includes('::'), `endpoint 层 label 不得带映射形态后缀: ${r.peak.label}`);
    });

    it('映射 target_protocol 覆盖:conversionTarget 反映覆盖,protocolOverride 输出', () => {
        const localEndpoints = [{
            path: '/ovr', default_backend: 'glm-b', protocol: 'anthropic-compat',
            mappings: [
                { pattern: 'resp', target_backend: 'glm-b', target_protocol: 'openai-responses', regex: /resp/ },
                { pattern: 'native', target_backend: 'glm-b', target_protocol: 'anthropic', regex: /native/ },
            ],
        }];
        const r1 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'resp-x');
        assert.equal(r1.conversionTarget, 'responses');
        assert.equal(r1.protocolOverride, 'openai-responses');
        const r2 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'native-x');
        assert.equal(r2.conversionTarget, null);
        assert.equal(r2.protocolOverride, 'anthropic');
        const r3 = admin.resolvePlayground(BACKENDS, localEndpoints, '/ovr', 'other');
        assert.equal(r3.conversionTarget, 'chat');
        assert.equal(r3.protocolOverride, null);
    });

    it('passthrough 端点带 target_protocol 映射:覆盖不生效,protocolOverride 与 conversionTarget 均为 null', () => {
        const localEndpoints = [{
            path: '/pass-ovr', default_backend: 'glm-b', protocol: 'passthrough',
            mappings: [{ pattern: 'resp', target_backend: 'glm-b', target_protocol: 'openai-responses', regex: /resp/ }],
        }];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/pass-ovr', 'resp-x');
        assert.equal(r.matched, true);
        assert.equal(r.protocolOverride, null);
        assert.equal(r.conversionTarget, null);
        assert.equal(r.protocolConversion, false);
    });

    it('映射缺 target_backend 回退 default_backend(修复配置合法但运行期必 502)', () => {
        const localEndpoints = [{
            path: '/fb', default_backend: 'glm-b', protocol: 'anthropic-compat',
            mappings: [{ pattern: 'x', regex: /x/ }],
        }];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/fb', 'x');
        assert.equal(r.matched, true);
        assert.equal(r.targetBackendId, 'glm-b');
        assert.equal(r.backendExists, true);
        assert.equal(r.conversionTarget, 'chat');
        // 映射与 default_backend 均未指定:仍为无后端(热路径 502 的口径不变)
        const noDef = [{ path: '/nodef', protocol: 'anthropic-compat', mappings: [{ pattern: 'x', regex: /x/ }] }];
        const rn = admin.resolvePlayground(BACKENDS, noDef, '/nodef', 'x');
        assert.equal(rn.targetBackendId, null);
        assert.equal(rn.backendExists, false);
    });

    it('别名入口:先解析目标端点再模拟,viaAlias/resolvedTargetPath 输出', () => {
        const localEndpoints = [
            { path: '/real', default_backend: 'glm-b', protocol: 'anthropic-compat',
              mappings: [{ pattern: 'opus', target_backend: 'glm-b', target_model: 'glm-5.3-flash', regex: /opus/ }] },
            { path: '/door', alias_target: '/real', stripPathPrefix: true },
        ];
        const r = admin.resolvePlayground(BACKENDS, localEndpoints, '/door', 'claude-opus-4');
        assert.equal(r.viaAlias, true);
        assert.equal(r.resolvedTargetPath, '/real');
        assert.equal(r.endpoint.path, '/door');
        assert.equal(r.endpoint.protocol, 'anthropic-compat'); // 生效协议取目标端点
        assert.equal(r.matched, true);
        assert.equal(r.pattern, 'opus');
        assert.equal(r.finalModel, 'glm-5.3-flash');
        assert.equal(r.conversionTarget, 'chat');
        const direct = admin.resolvePlayground(BACKENDS, localEndpoints, '/real', 'claude-opus-4');
        assert.equal(direct.viaAlias, false);
        assert.equal(direct.resolvedTargetPath, null);
    });

    it('别名 + peakCtx:按目标端点窗口判定,绑定键与 label 取目标 path', () => {
        const PEAK_DAY = { tz: null, windows: [{ startMin: 0, endMin: 1440 }], windowsRaw: [] };
        const peakBackends = { 'glm-b': { target: 'x', protocol: 'openai', _peak: null } };
        const endpoints = [
            { path: '/real', default_backend: 'glm-b', protocol: 'anthropic-compat', _peak: PEAK_DAY, mappings: [] },
            { path: '/door', alias_target: '/real', stripPathPrefix: true },
        ];
        const exempt = new Map();
        const ctx = { exemptLookup: k => exempt.get(k) || 0, nowMs: 1750000000000 };
        const blocked = admin.resolvePlayground(peakBackends, endpoints, '/door', 'm', ctx);
        assert.equal(blocked.viaAlias, true);
        assert.equal(blocked.resolvedTargetPath, '/real');
        assert.equal(blocked.peak.blocked, true);
        assert.equal(blocked.peak.level, 'endpoint');
        assert.equal(blocked.peak.key, peakMod.bindingKey('endpoint', '/real'), '别名共享目标绑定键');
        assert.equal(blocked.peak.label, '/real', 'label 取目标端点 path');
        // 按目标绑定键赦免后经别名放行
        exempt.set(peakMod.bindingKey('endpoint', '/real'), ctx.nowMs + 60000);
        const passed = admin.resolvePlayground(peakBackends, endpoints, '/door', 'm', ctx);
        assert.equal(passed.peak.blocked, false);
        assert.equal(passed.peak.key, peakMod.bindingKey('endpoint', '/real'));
        assert.equal(passed.peak.exemptUntil, ctx.nowMs + 60000);
    });

    it('别名 alias_target 目标缺失:返回 ENDPOINT_NOT_FOUND', () => {
        const onlyAlias = [{ path: '/door', alias_target: '/missing' }];
        assert.deepEqual(admin.resolvePlayground(BACKENDS, onlyAlias, '/door', 'x'), { error: 'ENDPOINT_NOT_FOUND' });
    });

    it('禁用端点与别名目标禁用返回 ENDPOINT_DISABLED；禁用映射跳过', () => {
        const eps = [
            { path: '/off', default_backend: 'glm-b', disabled: true, mappings: [] },
            { path: '/blocked', default_backend: 'glm-b', disabled: true, mappings: [] },
            { path: '/via', alias_target: '/blocked' },
            { path: '/m', default_backend: 'glm-b', protocol: 'passthrough', mappings: [
                { pattern: 'opus', disabled: true, target_backend: 'ds-b', target_model: 'never', regex: /opus/ },
                { pattern: 'sonnet', target_backend: 'ds-b', target_model: 'hit', regex: /sonnet/ },
            ] },
        ];
        assert.deepEqual(admin.resolvePlayground(BACKENDS, eps, '/off', 'x'), { error: 'ENDPOINT_DISABLED' });
        assert.deepEqual(admin.resolvePlayground(BACKENDS, eps, '/via', 'x'), { error: 'ENDPOINT_DISABLED' });
        const skipped = admin.resolvePlayground(BACKENDS, eps, '/m', 'opus');
        assert.equal(skipped.matched, false);
        assert.equal(skipped.targetBackendId, 'glm-b');
        assert.equal(skipped.finalModel, 'opus');
        const next = admin.resolvePlayground(BACKENDS, eps, '/m', 'sonnet');
        assert.equal(next.matched, true);
        assert.equal(next.finalModel, 'hit');
    });
});

describe('buildPeakBindings', () => {
    const PEAK_NULL_TZ = { tz: null, windows: [{ startMin: 480, endMin: 720 }], windowsRaw: [{ start: '08:00', end: '12:00' }] };
    const PEAK_TZED = { tz: 'Asia/Shanghai', windows: PEAK_NULL_TZ.windows, windowsRaw: PEAK_NULL_TZ.windowsRaw };
    const bindOne = peak => admin.buildPeakBindings(
        { 'glm-b': { target: 'x', protocol: 'openai', _peak: peak } }, [], 'env', null, () => 0, true)[0];

    it('null tz 在 bindings 出口解析为服务器 IANA 时区名（面板状态判定与服务端同语义）', () => {
        const b = bindOne(PEAK_NULL_TZ);
        assert.equal(typeof b.tz, 'string');
        assert.ok(b.tz.length > 0, '解析后的 tz 为非空字符串');
        assert.equal(b.tz, Intl.DateTimeFormat().resolvedOptions().timeZone);
        assert.equal(b.tzRaw, null, '原值保留 null，供面板时段列显示「服务器本地」');
    });

    it('显式 tz 原样透传（tz 与 tzRaw 同值）', () => {
        const b = bindOne(PEAK_TZED);
        assert.equal(b.tz, 'Asia/Shanghai');
        assert.equal(b.tzRaw, 'Asia/Shanghai');
    });

    it('三层 label 形态并列：backend=id、endpoint=纯 path、mapping=path :: pattern', () => {
        const endpoints = [{
            path: '/glm', default_backend: 'glm-b', protocol: 'openai', _peak: PEAK_NULL_TZ,
            mappings: [{ pattern: 'opus', target_backend: 'glm-b', target_model: null, regex: /opus/, _peak: PEAK_NULL_TZ }],
        }];
        const out = admin.buildPeakBindings(
            { 'glm-b': { target: 'x', protocol: 'openai', _peak: PEAK_NULL_TZ } },
            endpoints, 'env', null, () => 0, true);
        assert.deepEqual(out.map(e => [e.level, e.label]), [
            ['backend', 'glm-b'],
            ['endpoint', '/glm'],
            ['mapping', '/glm :: opus'],
        ]);
        assert.ok(!out.find(e => e.level === 'endpoint').label.includes('::'),
            'endpoint 层 label 不得带映射形态后缀');
    });

    it('禁用端点/映射不列入高峰绑定', () => {
        const endpoints = [
            { path: '/off', disabled: true, default_backend: 'glm-b', _peak: PEAK_NULL_TZ,
              mappings: [{ pattern: 'p', regex: /p/, _peak: PEAK_NULL_TZ }] },
            { path: '/on', default_backend: 'glm-b', _peak: PEAK_NULL_TZ, mappings: [
                { pattern: 'off', disabled: true, regex: /off/, _peak: PEAK_NULL_TZ },
                { pattern: 'live', regex: /live/, _peak: PEAK_NULL_TZ },
            ] },
        ];
        const out = admin.buildPeakBindings(
            { 'glm-b': { target: 'x', protocol: 'openai', _peak: null } }, endpoints, 'env', null, () => 0, true);
        assert.deepEqual(out.map(e => [e.level, e.label]), [['endpoint', '/on'], ['mapping', '/on :: live']]);
    });
});

describe('admin.html 静态校验', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'admin.html'), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);

    it('内联 script 存在且语法合法（编译期校验，不执行）', () => {
        assert.ok(scripts.length > 0, '应存在内联 script');
        for (const code of scripts) new Function(code); // 语法错误时抛 SyntaxError
    });

    it('JS 引用的 DOM id 均存在于 HTML，且 id 无重复', () => {
        const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
        const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
        assert.deepEqual(dup, [], `HTML 存在重复 id: ${dup.join(', ')}`);
        const refs = [...scripts.join('\n').matchAll(/getElementById\('([^']+)'\)/g)].map(m => m[1]);
        assert.ok(refs.length > 0, '应存在 getElementById 引用');
        const missing = refs.filter(id => !ids.includes(id));
        assert.deepEqual(missing, [], `JS 引用了不存在的 id: ${missing.join(', ')}`);
    });

    it('不使用 innerHTML/outerHTML/insertAdjacentHTML/document.write/eval（XSS 防护约束）', () => {
        const code = scripts.join('\n');
        assert.ok(!/\.(innerHTML|outerHTML|insertAdjacentHTML)\s*=/.test(code), '不得对 HTML 注入属性赋值');
        assert.ok(!/document\.write\s*\(/.test(code), '不得使用 document.write');
        assert.ok(!/\beval\s*\(/.test(code), '不得使用 eval');
    });

    it('包含协议转换徽标文案（Anthropic → OpenAI Chat / Responses）', () => {
        assert.ok(html.includes('Anthropic → OpenAI Chat 协议转换'), '缺少 Chat 协议转换徽标文案');
        assert.ok(html.includes('Anthropic → OpenAI Responses 协议转换'), '缺少 Responses 协议转换徽标文案');
    });

    it('HTML 不引用外部资源（零依赖契约）', () => {
        assert.ok(!/<link\b/i.test(html), '不得有外部 <link>');
        // 同源自带的浏览器共享模块（/_admin/viewer/*.js，随仓库走、无 CDN、无构建步骤）
        // 不算外部依赖（Task 17 起三档 tab 的族解析器/增量扫描器走这条路）；
        // 除此之外不得有任何 <script src>。
        // 引号形式要全认：双引号 / 单引号 / 无引号都要抓到（否则 <script src='https://cdn/x.js'>
        // 这类写法会从护栏缝里漏过去，护栏比改动前还弱）。
        const srcs = [...html.matchAll(/<script[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
            .map(m => (m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3])));
        const external = srcs.filter(u => !u.startsWith('/_admin/viewer/'));
        assert.deepEqual(external, [], `不得引用外部脚本: ${external.join(', ')}`);
        // 任何资源属性（script/img/link…）都不得指向 http(s) 外部地址
        const urls = [...html.matchAll(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)]
            .map(m => (m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3])));
        const remote = urls.filter(u => /^https?:/i.test(u) && !u.startsWith('data:'));
        assert.deepEqual(remote, [], `不得引用外部 URL 资源: ${remote.join(', ')}`);
    });
});

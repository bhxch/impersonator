// reload.test.js
// config 模块单元测试:env 文件解析、前者为准合并(敏感 key 限位)、配置快照构建、
// HOLIDAY_CN_SOURCE 多源解析。
// 运行:bun test tests/unit/reload.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const config = require('../../src/config');
const { HOLIDAY_CN_URL } = require('../../src/holidays');

describe('parseEnvFile', () => {
    it('基本赋值与整行注释(# 与 ;)', () => {
        assert.deepEqual(config.parseEnvFile('A=1\n# 注释\n; 注释2\nB=2'), { A: '1', B: '2' });
    });

    it('行内注释:未加引号值中前置空白符后的 # 被剥离;行首 # 是值的一部分', () => {
        assert.deepEqual(config.parseEnvFile('K=true   # 模型映射日志'), { K: 'true' });
        assert.deepEqual(config.parseEnvFile('H=#tag'), { H: '#tag' });
    });

    it('CRLF 行尾不残留 \\r', () => {
        assert.deepEqual(config.parseEnvFile('A=true\r\nB=2\r\n'), { A: 'true', B: '2' });
    });

    it('单引号跨行:内部换行与 # 原样保留(示例文件形态)', () => {
        const text = "BACKENDS='{\n  \"a\": {\n    \"target\": \"https://x/api # o\"\n  }\n}'";
        const out = config.parseEnvFile(text);
        assert.deepEqual(JSON.parse(out.BACKENDS), { a: { target: 'https://x/api # o' } });
        assert.ok(out.BACKENDS.includes('#'), '引号内 # 不应被剥离');
    });

    it('双引号字面量:不展开变量、不处理转义', () => {
        assert.deepEqual(config.parseEnvFile('P="a #b  $X"'), { P: 'a #b  $X' });
    });

    it('值裁剪与引号后残留忽略', () => {
        assert.deepEqual(config.parseEnvFile("  A=  x  \nB='y' 尾注\nC='z' # 注"), { A: 'x', B: 'y', C: 'z' });
    });

    it('无 = 的非注释行与空 key 跳过', () => {
        assert.deepEqual(config.parseEnvFile('garbage\n=a\n=b=1'), {});
        assert.deepEqual(config.parseEnvFile('=v'), {});
    });

    it('重复 key 后者覆盖', () => {
        assert.deepEqual(config.parseEnvFile('A=1\nA=2'), { A: '2' });
    });

    it('值含 =(按首个 = 切分)', () => {
        assert.deepEqual(config.parseEnvFile('U=a=b'), { U: 'a=b' });
    });

    it('末行漏闭引号:值吞到 EOF 且发出告警', () => {
        const warns = [];
        const out = config.parseEnvFile("K='abc", m => warns.push(m));
        assert.equal(out.K, 'abc');
        assert.ok(warns.length === 1 && warns[0].includes('K'), '应发出含 key 名的未闭合告警');
    });

    it('中间漏闭引号:吞掉后续 key 且发出告警', () => {
        const warns = [];
        const out = config.parseEnvFile("A='x\nB=2", m => warns.push(m));
        assert.equal(out.A, 'x\nB=2', '未闭合引号吞至文件末尾(既有吞并行为,方向为漏配)');
        assert.equal(out.B, undefined, 'B 被吞掉');
        assert.ok(warns.length === 1 && warns[0].includes('A'), '应发出含 key 名的未闭合告警');
    });

    it('正常闭合不告警', () => {
        const warns = [];
        const out = config.parseEnvFile("A='x'\nB=2", m => warns.push(m));
        assert.deepEqual(out, { A: 'x', B: '2' });
        assert.deepEqual(warns, []);
    });
});

describe('buildConfig', () => {
    it('默认值', () => {
        const cfg = config.buildConfig({});
        assert.deepEqual(cfg.listen, { host: '127.0.0.1', port: 80 });
        assert.deepEqual(cfg.log, { modelMapping: true, protocolConvert: true, rateLimit: true, bufferSize: 1000 });
        assert.equal(cfg.admin.password, '');
        assert.equal(cfg.admin.cookieSecure, false);
        assert.deepEqual(cfg.backends, {});
        assert.deepEqual(cfg.endpoints, []);
    });

    it('显式值(port 保持字符串)', () => {
        const cfg = config.buildConfig({
            LISTEN_HOST: '0.0.0.0', LISTEN_PORT: '9000', LOG_MODEL_MAPPING: 'false',
            ADMIN_PASSWORD: 'p', ADMIN_COOKIE_SECURE: 'true',
        });
        assert.equal(cfg.listen.host, '0.0.0.0');
        assert.equal(cfg.listen.port, '9000');
        assert.equal(cfg.log.modelMapping, false);
        assert.equal(cfg.log.protocolConvert, true);
        assert.equal(cfg.log.rateLimit, true);
        assert.equal(cfg.admin.password, 'p');
        assert.equal(cfg.admin.cookieSecure, true);
    });

    it('预处理搬移正确性:protocol 默认、URL 拆解、正则编译、responseModel 校验', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([{
                path: '/x', default_backend: 'api',
                mappings: [{ pattern: 'opus', target_backend: 'api', target_model: 'm' }],
                responseModel: 'bogus',
            }]),
        });
        const b = cfg.backends.api;
        assert.equal(b.protocol, 'openai');
        assert.equal(b._protocol, 'https:');
        assert.equal(b._hostname, 'api.example.com');
        assert.equal(b._port, 443); // URL 无显式端口时回退为数字(原样搬移的现行语义)
        assert.equal(b._basePath, '/v1');
        const ep = cfg.endpoints[0];
        assert.equal(ep.protocol, 'passthrough'); // 缺省 = 透传（legacy openai 归一后的新值）
        assert.ok(ep.mappings[0].regex instanceof RegExp);
        assert.ok(!('responseModel' in ep), '非法 responseModel 应被移除');
    });

    it('端点协议值归一:legacy anthropic/openai → 新值;未知 → passthrough', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([
                { path: '/a', default_backend: 'api', protocol: 'anthropic' },
                { path: '/b', default_backend: 'api', protocol: 'openai' },
                { path: '/c', default_backend: 'api', protocol: 'weird' },
                { path: '/d', default_backend: 'api', protocol: 'anthropic-compat' },
            ]),
        });
        assert.deepEqual(cfg.endpoints.map(e => e.protocol),
            ['anthropic-compat', 'passthrough', 'passthrough', 'anthropic-compat']);
    });

    it('后端协议别名归一:responses → openai-responses;其余原样', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({
                gw: { target: 'https://gw.example/v1', protocol: 'responses' },
                oa: { target: 'https://oa.example/v1', protocol: 'openai' },
                an: { target: 'https://an.example/v1', protocol: 'anthropic' },
                df: { target: 'https://df.example/v1' },
                unk: { target: 'https://unk.example/v1', protocol: 'weird' },
            }),
            ENDPOINTS: JSON.stringify([{ path: '/gw', default_backend: 'gw', protocol: 'anthropic-compat' }]),
        });
        assert.equal(cfg.backends.gw.protocol, 'openai-responses');
        assert.equal(cfg.backends.oa.protocol, 'openai');
        assert.equal(cfg.backends.an.protocol, 'anthropic');
        assert.equal(cfg.backends.df.protocol, 'openai');
        assert.equal(cfg.backends.unk.protocol, 'weird', '未知协议原样保留');
        assert.equal(cfg.endpoints[0].default_backend, 'gw');
    });

    it('协议别名查表不受原型键影响：constructor/toString 不命中', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({
                c: { target: 'https://c.example/v1', protocol: 'constructor' },
                s: { target: 'https://s.example/v1', protocol: 'toString' },
            }),
            ENDPOINTS: JSON.stringify([
                { path: '/c', default_backend: 'c', protocol: 'constructor' },
                { path: '/s', default_backend: 'c', protocol: 'toString' },
            ]),
        });
        assert.equal(cfg.backends.c.protocol, 'constructor');
        assert.equal(cfg.backends.s.protocol, 'toString');
        assert.equal(cfg.endpoints[0].protocol, 'passthrough');
        assert.equal(cfg.endpoints[1].protocol, 'passthrough');
    });

    it('/_admin 冲突警告包含端点 path', () => {
        const origWarn = console.warn;
        const warns = [];
        console.warn = (m) => warns.push(String(m));
        try {
            config.buildConfig({
                BACKENDS: JSON.stringify({ b: { target: 'https://x.example.com' } }),
                ENDPOINTS: JSON.stringify([{ path: '/_admin/x', default_backend: 'b' }]),
            });
        } finally {
            console.warn = origWarn;
        }
        assert.ok(warns.some(m => m.includes('/_admin/x')), '警告应含冲突 path');
    });

    it('BACKENDS 坏 JSON 抛错', () => {
        assert.throws(() => config.buildConfig({ BACKENDS: '{' }));
    });

    it('backend.target 坏 URL 抛错', () => {
        assert.throws(() => config.buildConfig({ BACKENDS: JSON.stringify({ b: { target: ':::' } }) }));
    });

    it('mappings 坏正则抛错', () => {
        assert.throws(() => config.buildConfig({
            BACKENDS: JSON.stringify({ b: { target: 'https://x.example.com' } }),
            ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'b', mappings: [{ pattern: '(' }] }]),
        }));
    });

    it('引用完整性:default_backend 指向不存在的后端抛错', () => {
        assert.throws(() => config.buildConfig({
            BACKENDS: '{}',
            ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'ghost' }]),
        }), /ghost/);
    });

    it('引用完整性:mappings target_backend 指向不存在的后端抛错', () => {
        assert.throws(() => config.buildConfig({
            BACKENDS: JSON.stringify({ b: { target: 'https://x.example.com' } }),
            ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'b', mappings: [{ pattern: 'm', target_backend: 'ghost' }] }]),
        }), /ghost/);
    });

    it('新增字段: sudoPassword/log.bufferSize/capture 且钳制生效', () => {
        const cfg = config.buildConfig({ SUDO_PASSWORD: 'sp', LOG_BUFFER_SIZE: '1',
            CAPTURE_DIR: '/tmp/cap', CAPTURE_MAX_BODY: '999', CAPTURE_MAX_FILE_SIZE: 'abc',
            CAPTURE_KEEP_DAYS: '9999' });
        assert.equal(cfg.admin.sudoPassword, 'sp');
        assert.equal(cfg.log.bufferSize, 100);            // 钳下界
        assert.deepEqual(cfg.capture, { dir: '/tmp/cap', maxBody: -1,   // 999 非法回退默认(-1 不截断)
            maxFileSize: 104857600, keepDays: 365 });       // abc 回退默认; 9999 钳上界
        const cfg2 = config.buildConfig({});
        assert.equal(cfg2.admin.sudoPassword, '');
        assert.equal(cfg2.log.bufferSize, 1000);
        assert.equal(cfg2.capture.dir, '');
    });
    it('CAPTURE_MAX_BODY: 默认 -1 不截断；-1 与正值合法；其余非法回退 -1 并 warn', () => {
        assert.equal(config.buildConfig({}).capture.maxBody, -1, '未设置默认 -1（不截断）');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '-1' }).capture.maxBody, -1, '-1 原样返回');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '1024' }).capture.maxBody, 1024, '下界正值合法');
        assert.equal(config.buildConfig({ CAPTURE_MAX_BODY: '104857600' }).capture.maxBody, 104857600, '上界正值合法');

        const origWarn = console.warn;
        const warns = [];
        console.warn = (m) => warns.push(String(m));
        let bad;
        try {
            bad = ['0', '1023', '104857601', '10MB', '1e6', '2048abc']
                .map(v => config.buildConfig({ CAPTURE_MAX_BODY: v }).capture.maxBody);
        } finally {
            console.warn = origWarn;
        }
        assert.deepEqual(bad, [-1, -1, -1, -1, -1, -1], '非法/越界值回退默认 -1');
        assert.equal(warns.length, 6, '每个非法值各发一条回退告警');
        assert.ok(warns.every(m => m.includes('CAPTURE_MAX_BODY')), '告警应点名 CAPTURE_MAX_BODY');
    });
    it('敏感键扩充: ENDPOINTS_FILE/SUDO_PASSWORD/CAPTURE_DIR 第二文件即拒', () => {
        assert.throws(() => config.mergeEnvFirstWins({}, [{}, { SUDO_PASSWORD: 'x' }]));
        assert.throws(() => config.mergeEnvFirstWins({}, [{}, { CAPTURE_DIR: 'x' }]));
        assert.throws(() => config.mergeEnvFirstWins({}, [{}, { ENDPOINTS_FILE: 'x' }]));
    });
    it('intEnv 严格整数: 尾部垃圾/科学计数回退默认并 warn, 负整数照常钳制', () => {
        const origWarn = console.warn;
        const warns = [];
        console.warn = (m) => warns.push(String(m));
        let cfg;
        try {
            cfg = config.buildConfig({ LOG_BUFFER_SIZE: '100abc', CAPTURE_KEEP_DAYS: '1e3' });
        } finally {
            console.warn = origWarn;
        }
        assert.equal(cfg.log.bufferSize, 1000, "'100abc' 不得被 parseInt 宽松收为 100");
        assert.equal(cfg.capture.keepDays, 7, "'1e3' 不得被 parseInt 宽松收为 1");
        assert.equal(warns.length, 2, '两个非法值各发一条回退告警');
        assert.ok(warns.every(m => m.includes('无效')));
        const clamped = config.buildConfig({ CAPTURE_KEEP_DAYS: '-5' });
        assert.equal(clamped.capture.keepDays, 1, '严格通过后负整数仍走钳制下界');
    });
    it('映射协议覆盖 target_protocol:responses 简写归一 / null 缺省移除 / 非法拒载', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [
                { pattern: 'a', target_backend: 'api', target_protocol: 'responses' },
                { pattern: 'b', target_backend: 'api', target_protocol: null },
                { pattern: 'c', target_backend: 'api', target_protocol: 'anthropic' },
                { pattern: 'd', target_backend: 'api' },
                { pattern: 'e', target_backend: 'api', target_protocol: 'openai' },
                { pattern: 'f', target_backend: 'api', target_protocol: 'openai-responses' },
            ] }]),
        });
        const ms = cfg.endpoints[0].mappings;
        assert.equal(ms[0].target_protocol, 'openai-responses');
        assert.ok(!('target_protocol' in ms[1]), 'null 视为缺省并移除键');
        assert.equal(ms[2].target_protocol, 'anthropic');
        assert.ok(!('target_protocol' in ms[3]));
        assert.equal(ms[4].target_protocol, 'openai', '规范值 openai 原样通过');
        assert.equal(ms[5].target_protocol, 'openai-responses', '规范值 openai-responses 原样通过');
        assert.throws(() => config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [
                { pattern: 'a', target_backend: 'api', target_protocol: 'gemini' }] }]),
        }), (e) => e.message === '端点 [/x] 映射 [a] target_protocol 取值无效: gemini');
    });
    it('端点/映射 disabled 字段:布尔通过、缺省不物化、非布尔拒载、禁用项仍校验', () => {
        const cfg = config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([
                { path: '/x', default_backend: 'api', disabled: true, mappings: [
                    { pattern: 'a', target_backend: 'api', disabled: false },
                    { pattern: 'b', target_backend: 'api', disabled: true },
                ] },
                { path: '/y', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'api' }] },
                { path: '/z', alias_target: '/x', disabled: true },
            ]),
        });
        assert.equal(cfg.endpoints[0].disabled, true);
        assert.equal(cfg.endpoints[0].mappings[0].disabled, false);
        assert.equal(cfg.endpoints[0].mappings[1].disabled, true);
        assert.ok(!('disabled' in cfg.endpoints[1]), '缺省不得物化 disabled');
        assert.ok(!('disabled' in cfg.endpoints[1].mappings[0]));
        assert.equal(cfg.endpoints[2].disabled, true, '别名端点允许 disabled');
        const base = { BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }) };
        for (const bad of ['true', 1, null, {}]) {
            assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', disabled: bad }]) }),
                (e) => e.message === '端点 [/x] disabled 须为布尔值');
            assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'api', disabled: bad }] }]) }),
                (e) => e.message === '端点 [/x] 映射 [p] disabled 须为布尔值');
        }
        assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: '(', disabled: true }] }]) }), /正则编译失败/);
        assert.throws(() => config.buildConfig({ ...base, ENDPOINTS: JSON.stringify([{ path: '/x', default_backend: 'api', mappings: [{ pattern: 'p', target_backend: 'missing', disabled: true }] }]) }), /未定义的后端 \[missing\]/);
    });
    it('别名端点:等价默认字段放行,实质覆盖按原始输入拒载', () => {
        const ok = config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([
                { path: '/real', default_backend: 'api' },
                { path: '/a', alias_target: '/real' },
                { path: '/b', alias_target: '/real', protocol: 'passthrough', mappings: [], default_backend: null, responseModel: 'upstream', peak: null, maxRetryAfter: null },
                { path: '/c', alias_target: '/real', stripPathPrefix: true },
                // default_backend 空串等价缺省:归一为 delete,不触发「引用了未定义的后端 []」
                { path: '/d', alias_target: '/real', default_backend: '' },
                // 历史拼写 protocol:'openai' 等价 passthrough,别名校验应放行
                { path: '/e', alias_target: '/real', protocol: 'openai' },
            ]),
        });
        assert.equal(ok.endpoints.length, 6);
        assert.equal(ok.endpoints[1].alias_target, '/real');
        assert.ok(!('default_backend' in ok.endpoints[4]), '别名 default_backend 空串应归一为缺席');
        assert.equal(ok.endpoints[5].protocol, 'passthrough');
        const mk = (aliasEp) => config.buildConfig({
            BACKENDS: JSON.stringify({ api: { target: 'https://api.example.com/v1/' } }),
            ENDPOINTS: JSON.stringify([{ path: '/real', default_backend: 'api' }, aliasEp]),
        });
        assert.throws(() => mk({ path: '/a', alias_target: '/real', protocol: 'anthropic-compat' }), /不得声明继承类字段: protocol/);
        assert.throws(() => mk({ path: '/a', alias_target: '/real', mappings: [{ pattern: 'x' }] }), /不得声明继承类字段: mappings/);
        assert.throws(() => mk({ path: '/a', alias_target: '/real', default_backend: 'api' }), /不得声明继承类字段: default_backend/);
        assert.throws(() => mk({ path: '/a', alias_target: '/real', responseModel: 'requested' }), /不得声明继承类字段: responseModel/);
        assert.throws(() => mk({ path: '/a', alias_target: '/real', peak: { tz: 'UTC', windows: [{ start: '00:00', end: '01:00' }] } }), /不得声明继承类字段: peak/);
        assert.throws(() => mk({ path: '/a', alias_target: '/real', maxRetryAfter: 5 }), /不得声明继承类字段: maxRetryAfter/);
        assert.throws(() => mk({ path: '/a', alias_target: 123 }), /alias_target 须为字符串/);
    });

    it('别名引用校验:未定义目标/指向别名/指向自身抛错;定义顺序无关;前缀重叠仅告警', () => {
        const be = JSON.stringify({ api: { target: 'https://api.example.com/v1/' } });
        const build = (eps) => config.buildConfig({ BACKENDS: be, ENDPOINTS: JSON.stringify(eps) });
        assert.throws(() => build([{ path: '/a', alias_target: '/nope' }]), /未指向已存在的端点/);
        assert.throws(() => build([
            { path: '/real', default_backend: 'api' },
            { path: '/a1', alias_target: '/real' },
            { path: '/a2', alias_target: '/a1' },
        ]), /指向了别名端点或自身/);
        assert.throws(() => build([{ path: '/a', alias_target: '/a' }]), /指向了别名端点或自身/);
        const cfg = build([{ path: '/a', alias_target: '/real' }, { path: '/real', default_backend: 'api' }]);
        assert.equal(cfg.endpoints.length, 2); // 目标定义在别名之后也合法
        const warns = [];
        const orig = console.warn;
        console.warn = (...a) => warns.push(a.join(' '));
        try { build([{ path: '/real', default_backend: 'api' }, { path: '/real-alias', alias_target: '/real' }]); }
        finally { console.warn = orig; }
        assert.ok(warns.some(w => w.includes('前缀重叠')));
    });
});

describe('mergeEnvFirstWins', () => {
    it('文件层前者为准:靠前者赢、新 key 照常采纳', () => {
        const out = config.mergeEnvFirstWins({ A: 'base' }, [{ A: 'l1', B: '1' }, { A: 'l2', B: '2', C: '3' }]);
        assert.deepEqual(out, { A: 'l1', B: '1', C: '3' });
    });

    it('文件覆盖启动注入值(文件为权威源,否则重载无法生效)', () => {
        const out = config.mergeEnvFirstWins({ K: 'env' }, [{ K: 'file' }]);
        assert.deepEqual(out, { K: 'file' });
    });

    it('所有文件都不定义的 key 回退启动注入值(删行回退)', () => {
        const out = config.mergeEnvFirstWins({ D: 'env' }, [{}, {}]);
        assert.deepEqual(out, { D: 'env' });
    });

    it('后者同名 key 被忽略(不覆盖前者)', () => {
        const out = config.mergeEnvFirstWins({}, [{ K: 'v1' }, { K: 'v2' }]);
        assert.deepEqual(out, { K: 'v1' });
    });

    it('敏感 key 出现在第 2 层及之后抛错(消息含 key 名)', () => {
        assert.throws(() => config.mergeEnvFirstWins({}, [{}, { BACKENDS: '{}' }]), /BACKENDS/);
    });

    it('敏感 key 在第 1 层允许', () => {
        const out = config.mergeEnvFirstWins({}, [{ ADMIN_PASSWORD: 'p' }, {}]);
        assert.deepEqual(out, { ADMIN_PASSWORD: 'p' });
    });

    it('非敏感新 key 任意层可加', () => {
        const out = config.mergeEnvFirstWins({}, [{}, { ENDPOINTS: '[]' }, { LOG_MODEL_MAPPING: 'false' }]);
        assert.deepEqual(out, { ENDPOINTS: '[]', LOG_MODEL_MAPPING: 'false' });
    });

    it('保留键: 任何 env 层(含第一文件)与 baseEnv 手写即拒', () => {
        assert.throws(() => config.mergeEnvFirstWins({}, [{ BACKEND_PEAKS: '{}' }]), /保留键/);
        assert.throws(() => config.mergeEnvFirstWins({}, [{}, { BACKEND_PEAKS: '{}' }]), /保留键/);
    });
});

// ---------- peak 配置(三层解析 + BACKEND_PEAKS 保留键/文件覆盖) ----------
const PEAK = { tz: 'UTC', spillMin: 0, windows: [{ start: '09:00', end: '10:00' }] }; // spillMin:0 保持窗口原值断言(溢出行为另测)
const bk = (peak) => JSON.stringify({ a: { target: 'https://x', ...(peak ? { peak } : {}) } });

describe('peak 配置', () => {
    it('env 模式：BACKENDS[*].peak / endpoint.peak / mapping.peak 解析为 _peak', () => {
        const cfg = config.buildConfig({
            BACKENDS: bk(PEAK),
            ENDPOINTS: JSON.stringify([{ path: '/e', peak: PEAK, mappings: [{ pattern: 'p', target_backend: 'a', peak: PEAK }] }]),
        });
        assert.deepEqual(cfg.backends.a._peak.windows, [{ startMin: 540, endMin: 600 }]);
        assert.deepEqual(cfg.backends.a.peak, PEAK, 'env 模式 peak 原样保留(生效原始值)');
        assert.equal(cfg.endpoints[0]._peak.tz, 'UTC');
        assert.equal(cfg.endpoints[0].mappings[0]._peak.windows[0].startMin, 540);
        assert.equal(cfg.peakBackendSource, 'env');
        assert.deepEqual(cfg.peakOverriddenEnv, {});
    });
    it('文件模式：BACKEND_PEAKS 覆盖 env peak 并记入 peakOverriddenEnv；引用缺失抛错', () => {
        const PEAK2 = { tz: 'UTC', spillMin: 0, windows: [{ start: '11:00', end: '12:00' }] };
        const cfg = config.buildConfig({ BACKENDS: bk(PEAK), BACKEND_PEAKS: JSON.stringify({ a: PEAK2 }), ENDPOINTS: '[]' });
        assert.equal(cfg.backends.a._peak.windows[0].startMin, 660);
        assert.equal(cfg.backends.a.peak.windows[0].start, '11:00');
        assert.equal(cfg.peakBackendSource, 'file');
        assert.deepEqual(cfg.peakOverriddenEnv.a.windows, [{ startMin: 540, endMin: 600 }]);
        assert.throws(() => config.buildConfig({ BACKENDS: bk(), BACKEND_PEAKS: '{"zz":{}}', ENDPOINTS: '[]' }), /未定义的后端 \[zz\]/);
        assert.throws(() => config.buildConfig({ BACKENDS: bk(), BACKEND_PEAKS: 'not-json', ENDPOINTS: '[]' }), /BACKEND_PEAKS 解析失败/);
    });
    it('非法 peak（坏 tz / 重叠）抛错带层级标签；RESERVED_KEYS 手写拒绝', () => {
        assert.throws(() => config.buildConfig({ BACKENDS: bk({ tz: 'Bad/Tz', windows: [{ start: '09:00', end: '10:00' }] }), ENDPOINTS: '[]' }), /后端 \[a\]/);
        assert.throws(() => config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', peak: { windows: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '12:00' }] } }] ) }), /端点 \[\/e\]/);
        assert.throws(() => config.mergeEnvFirstWins({}, { BACKEND_PEAKS: '{}' }), /保留键/);
        assert.throws(() => config.mergeEnvFirstWins({ BACKEND_PEAKS: '{}' }, []), /保留键/);
    });
    it('S5/T2-2: 文件模式下 backendPeaks 值非法 → label 注明（backendPeaks）', () => {
        assert.throws(
            () => config.buildConfig({
                BACKENDS: bk(),
                BACKEND_PEAKS: JSON.stringify({ a: { tz: 'Bad/Tz', windows: [{ start: '09:00', end: '10:00' }] } }),
                ENDPOINTS: '[]',
            }),
            /后端 \[a\]（backendPeaks）/,
        );
    });
    it('S5/T2-2: 被文件覆盖的 env peak 非法 → label 注明（env peak，被文件覆盖）', () => {
        assert.throws(
            () => config.buildConfig({
                BACKENDS: bk({ tz: 'Bad/Tz', windows: [{ start: '09:00', end: '10:00' }] }),
                BACKEND_PEAKS: JSON.stringify({ a: PEAK }),
                ENDPOINTS: '[]',
            }),
            /后端 \[a\]（env peak，被文件覆盖）/,
        );
    });
    it('S5/T2-2: env 模式非法 peak → label 仍为 后端 [id]，无括号注', () => {
        let msg = '';
        try {
            config.buildConfig({ BACKENDS: bk({ tz: 'Bad/Tz', windows: [{ start: '09:00', end: '10:00' }] }), ENDPOINTS: '[]' });
            assert.fail('应抛错');
        } catch (e) {
            msg = e.message;
        }
        assert.ok(msg.includes('后端 [a]'), `应含层级标签: ${msg}`);
        assert.ok(!msg.includes('（'), `env 模式 label 不含括号注: ${msg}`);
    });
    it('S6/T2-1: BACKEND_PEAKS 为 null/[] 拒绝（须为对象）', () => {
        assert.throws(() => config.buildConfig({ BACKENDS: bk(), BACKEND_PEAKS: 'null', ENDPOINTS: '[]' }), /BACKEND_PEAKS.*对象/);
        assert.throws(() => config.buildConfig({ BACKENDS: bk(), BACKEND_PEAKS: '[]', ENDPOINTS: '[]' }), /BACKEND_PEAKS.*对象/);
    });
    it('S6/T2-3: mapping 层坏 peak 抛错含 端点 [/e] 映射 [p] 标签', () => {
        assert.throws(
            () => config.buildConfig({
                BACKENDS: bk(),
                ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', mappings: [{ pattern: 'p', target_backend: 'a', peak: { tz: 'Bad/Tz', windows: [{ start: '09:00', end: '10:00' }] } }] }]),
            }),
            /端点 \[\/e\] 映射 \[p\]/,
        );
    });
    it('S6/T2-4: BACKEND_PEAKS 空串视为空表（文件模式），env peak 被清 null 且记入 peakOverriddenEnv', () => {
        const cfg = config.buildConfig({ BACKENDS: bk(PEAK), BACKEND_PEAKS: '', ENDPOINTS: '[]' });
        assert.equal(cfg.peakBackendSource, 'file', '空串仍注入文件模式');
        assert.equal(cfg.backends.a.peak, null, '生效原始值被文件空表清为 null');
        assert.equal(cfg.backends.a._peak, null, '_peak 为 null 不限制');
        assert.deepEqual(cfg.peakOverriddenEnv.a.windows, [{ startMin: 540, endMin: 600 }], '被覆盖 env peak 记入 peakOverriddenEnv 供展示');
    });
    it('S6/T2-5: env 模式无 peak 后端 _peak === null', () => {
        const cfg = config.buildConfig({ BACKENDS: bk(), ENDPOINTS: '[]' });
        assert.equal(cfg.backends.a._peak, null);
        assert.equal(cfg.peakBackendSource, 'env');
    });
    it('S8/T4-1: peakHasAny——任一层有生效 _peak 即 true，全无（含被覆盖）则 false', () => {
        assert.equal(config.buildConfig({ BACKENDS: bk(), ENDPOINTS: '[]' }).peakHasAny, false, '全无 peak → false');
        assert.equal(config.buildConfig({ BACKENDS: bk(PEAK), ENDPOINTS: '[]' }).peakHasAny, true, 'backend 层有 → true');
        assert.equal(
            config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', peak: PEAK }]) }).peakHasAny,
            true,
            'endpoint 层有 → true',
        );
        assert.equal(
            config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', mappings: [{ pattern: 'p', target_backend: 'a', peak: PEAK }] }]) }).peakHasAny,
            true,
            'mapping 层有 → true',
        );
        assert.equal(
            config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', disabled: true, peak: PEAK }]) }).peakHasAny,
            false,
            '禁用端点的 peak 不生效 → false',
        );
        assert.equal(
            config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', disabled: true, mappings: [{ pattern: 'p', target_backend: 'a', peak: PEAK }] }]) }).peakHasAny,
            false,
            '禁用端点下的映射 peak 不生效 → false',
        );
        assert.equal(
            config.buildConfig({ BACKENDS: bk(), ENDPOINTS: JSON.stringify([{ path: '/e', default_backend: 'a', mappings: [{ pattern: 'p', target_backend: 'a', disabled: true, peak: PEAK }] }]) }).peakHasAny,
            false,
            '禁用映射的 peak 不生效 → false',
        );
        const overridden = config.buildConfig({ BACKENDS: bk(PEAK), BACKEND_PEAKS: '{}', ENDPOINTS: '[]' });
        assert.equal(overridden.peakHasAny, false, '仅剩被覆盖的 env peak（不生效）→ false');
    });
});

// ---------- HOLIDAY_CN_SOURCE 多源解析(逗号分隔 1..5 源按序回退) ----------
describe('buildConfig HOLIDAY_CN_SOURCE', () => {
    // 以下各用例以最小合法 env 调 buildConfig({ ...最小必填, HOLIDAY_CN_SOURCE: X })
    it('未设置/空串/仅逗号空白 → 缺省单网络源,raw 为空串', () => {
        for (const env of [{}, { HOLIDAY_CN_SOURCE: '' }, { HOLIDAY_CN_SOURCE: ' , , ' }]) {
            const cfg = config.buildConfig(env);
            assert.equal(cfg.holidaySource.sources.length, 1);
            assert.equal(cfg.holidaySource.sources[0].type, 'network');
            assert.equal(cfg.holidaySource.sources[0].urlTemplate, HOLIDAY_CN_URL);
            assert.equal(cfg.holidaySource.sources[0].raw, '');
            assert.equal(cfg.holidaySource.raw, '');
        }
    });

    it('网络源缺 {year} → 抛错且消息含 HOLIDAY_CN_SOURCE', () => {
        assert.throws(() => config.buildConfig({ HOLIDAY_CN_SOURCE: 'https://x.example.com/holiday.json' }), /HOLIDAY_CN_SOURCE/);
    });

    it('本地源相对路径 → 抛错', () => {
        assert.throws(() => config.buildConfig({ HOLIDAY_CN_SOURCE: 'data/hc' }), /HOLIDAY_CN_SOURCE/);
    });

    it('超 5 源 → 抛错(恰 5 源合法)', () => {
        const src = (n) => `https://s${n}.example.com/{year}.json`;
        assert.throws(() => config.buildConfig({ HOLIDAY_CN_SOURCE: [1, 2, 3, 4, 5, 6].map(src).join(',') }), /HOLIDAY_CN_SOURCE/);
        const five = config.buildConfig({ HOLIDAY_CN_SOURCE: [1, 2, 3, 4, 5].map(src).join(',') });
        assert.equal(five.holidaySource.sources.length, 5);
    });

    it('切分/裁剪/空段丢弃/顺序保留/混排', () => {
        const raw = '/d/hc , ,https://x.example.com/{year}.json ';
        const cfg = config.buildConfig({ HOLIDAY_CN_SOURCE: raw });
        assert.equal(cfg.holidaySource.sources.length, 2, '空段应被丢弃');
        assert.deepEqual(cfg.holidaySource.sources.map(s => s.type), ['local', 'network'], '顺序保留且网络/本地可混排');
        assert.equal(cfg.holidaySource.sources[0].dir, '/d/hc');
        assert.equal(cfg.holidaySource.sources[0].raw, '/d/hc');
        assert.equal(cfg.holidaySource.sources[1].urlTemplate, 'https://x.example.com/{year}.json');
        assert.equal(cfg.holidaySource.raw, raw, '外层 raw 为逗号串原值(未裁剪)');
    });

    it('路径含逗号 → 切分后暴露为配置错误', () => {
        assert.throws(() => config.buildConfig({ HOLIDAY_CN_SOURCE: '/data/a,b' }), /HOLIDAY_CN_SOURCE/, '后半段非绝对路径应抛错');
    });

    it('非 http(s) scheme 按本地路径校验', () => {
        assert.throws(() => config.buildConfig({ HOLIDAY_CN_SOURCE: 'ftp://x.example.com/{year}' }), /HOLIDAY_CN_SOURCE/);
    });

    it('scheme 判型大小写不敏感:HTTPS:// 大写形态判网络源,值原样保留不归一', () => {
        const raw = 'HTTPS://X/{year}.json';
        const cfg = config.buildConfig({ HOLIDAY_CN_SOURCE: raw });
        assert.equal(cfg.holidaySource.sources.length, 1);
        assert.equal(cfg.holidaySource.sources[0].type, 'network', '大写 scheme 仍判网络(URL scheme 本不区分大小写)');
        assert.equal(cfg.holidaySource.sources[0].urlTemplate, raw, '值原样保留不归一');
        assert.equal(cfg.holidaySource.sources[0].raw, raw);
        assert.equal(cfg.holidaySource.raw, raw);
    });
});

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../../src/endpoints-store');

describe('mergeCredentials', () => {
    it('matchPath: 改 path 凭据保留, 新增端点凭据空, null 清除, 掩码回传 400 文案', () => {
        const cur = [{ path:'/old', inboundBearer:'sk-real-123456789' }];
        const r1 = store.mergeCredentials([{ matchPath:'/old', path:'/new', mappings:[] }], cur);
        assert.equal(r1.arr[0].inboundBearer, 'sk-real-123456789');
        const r2 = store.mergeCredentials([{ path:'/brand-new', mappings:[] }], cur);
        assert.ok(!('inboundBearer' in r2.arr[0]) || r2.arr[0].inboundBearer == null);
        const r3 = store.mergeCredentials([{ path:'/old', inboundBearer:null, mappings:[] }], cur);
        assert.equal(r3.arr[0].inboundBearer, null);
        const e = store.mergeCredentials([{ path:'/old', inboundBearer:'sk-re...6789', mappings:[] }], cur);
        assert.ok(e.error && /掩码/.test(e.error));
    });
    it('inboundApiKey 三态: 继承 / null 清除 / 掩码回传 400 文案', () => {
        const cur = [{ path:'/ep', inboundApiKey:'ak-real-123456789' }];
        const keep = store.mergeCredentials([{ path:'/ep', mappings:[] }], cur);
        assert.equal(keep.arr[0].inboundApiKey, 'ak-real-123456789');
        const clear = store.mergeCredentials([{ path:'/ep', inboundApiKey:null, mappings:[] }], cur);
        assert.equal(clear.arr[0].inboundApiKey, null);
        const masked = store.mergeCredentials([{ path:'/ep', inboundApiKey:'ak-re...6789', mappings:[] }], cur);
        assert.ok(masked.error && /掩码/.test(masked.error));
    });
    it('凭据字段非字符串非 null 返回类型错误(fail-fast, 不静默按保持处理)', () => {
        const cur = [{ path:'/ep', inboundBearer:'sk-real-123456789', inboundApiKey:'ak-real-123456789' }];
        const num = store.mergeCredentials([{ path:'/ep', inboundBearer:123, mappings:[] }], cur);
        assert.ok(num.error && /字符串或 null/.test(num.error));
        const obj = store.mergeCredentials([{ path:'/ep', inboundApiKey:{ steal:true }, mappings:[] }], cur);
        assert.ok(obj.error && /字符串或 null/.test(obj.error));
    });
});

describe('reshapeWhitelist', () => {
    it('白名单整形剥离杂字段与 matchPath', () => {
        const out = store.reshapeWhitelist([{ path:'/a', disabled: true, matchPath:'/a', evil:'x', peak:null, mappings:[{pattern:'p', target_backend:'b', target_protocol:'responses', disabled: false, extra:1}] }]);
        assert.deepEqual(Object.keys(out[0]).sort(), ['alias_target','default_backend','disabled','inboundApiKey','inboundBearer','mappings','maxRetryAfter','path','peak','protocol','responseModel','stripPathPrefix']);
        assert.deepEqual(Object.keys(out[0].mappings[0]), ['pattern','target_backend','target_model','target_protocol','peak','disabled']);
        assert.equal(out[0].mappings[0].target_protocol, 'responses');
        assert.equal(out[0].disabled, true);
        assert.equal(out[0].mappings[0].disabled, false);
    });
    it('别名端点:alias_target 白名单保留,继承类杂字段剥离', () => {
        const out = store.reshapeWhitelist([{ path: '/door', alias_target: '/real', disabled: true, inboundApiKey: 'k', mappings: [], evil: 1 }]);
        assert.equal(out[0].alias_target, '/real');
        assert.equal(out[0].disabled, true);
        assert.deepEqual(out[0].mappings, []);
        assert.ok(!('evil' in out[0]), '非白名单字段应被剥离');
    });
});

describe('validateNoDupPath', () => {
    it('path 完全重复 400 文案 / 前缀重叠 warnings', () => {
        const dup = store.validateNoDupPath([{ path:'/a' }, { path:'/a' }]);
        assert.ok(dup.error && /完全重复/.test(dup.error) && dup.error.includes('/a'));
        const ov = store.validateNoDupPath([{ path:'/a' }, { path:'/a/v2' }]);
        assert.ok(!ov.error);
        assert.equal(ov.warnings.length, 1);
        assert.ok(/前缀重叠/.test(ov.warnings[0]) && ov.warnings[0].includes('/a/v2'));
        assert.deepEqual(store.validateNoDupPath([{ path:'/x' }, { path:'/y' }]).warnings, []);
    });
});

describe('atomicWrite0660', () => {
    it('atomicWrite0660: 内容落位且权限 0660', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'epstore-'));
        const fp = path.join(dir, 'endpoints.env');
        store.atomicWrite0660(fp, 'A=1\nB=2\n');
        assert.equal(fs.readFileSync(fp, 'utf8'), 'A=1\nB=2\n');
        assert.equal(fs.statSync(fp).mode & 0o777, 0o660);
        assert.deepEqual(fs.readdirSync(dir), ['endpoints.env']); // 无 tmp 残留
    });
});

describe('ENDPOINTS_FILE 对象形态', () => {
    it('parseEndpointsFileText：旧数组 / 对象 / 坏形态', () => {
        assert.deepEqual(store.parseEndpointsFileText('[]'), { endpoints: [], backendPeaks: {} });
        const obj = store.parseEndpointsFileText('{"endpoints":[{"path":"/a"}],"backendPeaks":{"b":{"tz":"UTC"}}}');
        assert.equal(obj.endpoints[0].path, '/a');
        assert.deepEqual(obj.backendPeaks.b, { tz: 'UTC' });
        assert.deepEqual(store.parseEndpointsFileText('{"endpoints":[]}').backendPeaks, {});
        assert.throws(() => store.parseEndpointsFileText('{}'), /形态无效/);
        assert.throws(() => store.parseEndpointsFileText('{"backendPeaks":{}}'), /形态无效/);
        assert.throws(() => store.parseEndpointsFileText('{"endpoints":{},"backendPeaks":{}}'), /形态无效/);
        assert.throws(() => store.parseEndpointsFileText('{"endpoints":[],"backendPeaks":[]}'), /形态无效/);
    });
    it('serializeEndpointsFile 往返', () => {
        const s = store.serializeEndpointsFile([{ path: '/a', peak: null }], { b: { tz: 'UTC', windows: [] } });
        assert.deepEqual(store.parseEndpointsFileText(s), { endpoints: [{ path: '/a', peak: null }], backendPeaks: { b: { tz: 'UTC', windows: [] } } });
    });
    it('reshapeWhitelist 透传 peak、剥离杂字段（更新既有键序断言含 peak）', () => {
        const out = store.reshapeWhitelist([{ path: '/a', peak: { tz: 'UTC' }, evil: 1, mappings: [{ pattern: 'p', peak: null, extra: 1 }] }]);
        assert.deepEqual(Object.keys(out[0]).sort(), ['alias_target','default_backend','disabled','inboundApiKey','inboundBearer','mappings','maxRetryAfter','path','peak','protocol','responseModel','stripPathPrefix']);
        assert.deepEqual(Object.keys(out[0].mappings[0]).sort(), ['disabled','pattern','peak','target_backend','target_model','target_protocol']);
    });
});

describe('saveChain', () => {
    it('串行执行, revCheck 不符 409 且跳过执行体, 失败不毒化链', async () => {
        const order = [];
        const p1 = store.saveChain(async () => { order.push(1); });
        const p2 = store.saveChain(async (revCheck) => { revCheck(); order.push(2); }, () => false);
        await assert.rejects(p2, (e) => e.code === 409 && /刷新后重试/.test(e.error));
        await p1;
        assert.deepEqual(order, [1]); // 409: 执行体整体跳过

        const p3 = store.saveChain(async () => { throw new Error('boom'); });
        const p4 = store.saveChain(async (revCheck) => { revCheck(); order.push(4); }, () => true);
        await assert.rejects(p3, /boom/);
        await p4;
        assert.deepEqual(order, [1, 4]); // 前序失败不阻断后续
    });
});

# holiday-cn 数据源可配置与「次年未公布」语义设计(短设计)

日期:2026-12-06
状态:已批准(单键 A 方案 + 逗号分隔多源按序回退)

## 背景与问题

1. **次年数据未公布被永久误报为错误**。现行 `holidays.js` 每日 `refreshYears(当年, 次年)`(impersonator.js:1243)。holiday-cn 数据由国务院公布后才录入仓库,通常每年 10–11 月才有次年 JSON → 每年 1 月 1 日起约 10 个月天天 404,全部记入 `lastError`:管理页永久告警徽标 + 每日 warn 日志,属误报(预期条件被当成故障)。
2. **数据源硬编码**。URL 常量写死 jsDelivr(holidays.js:11)。内网部署不可出网时 `holiday:'cn'` 不可用;也无法换 raw.githubusercontent、ghproxy 类 GitHub 反代或本地文件维护。

## 目标

- 次年「未公布」不再计为错误:状态中性暴露,公布当日由每日 tick 自动收录,无需任何干预。
- 数据源以单一 env 键可配,逗号分隔**多源按序自动回退**:每源为网络源(URL 模板,含 `{year}` 占位)或本地源(目录,内放 `{year}.json`),网络/本地可混排。
- 源配置支持热重载;变更后清缓存并立即重拉(不等下一个 24h tick)。
- 网络拉取加 10s 超时(现行 fetch 无超时,挂死要空转一天)。

## 非目标

- holiday-cn 以外的节假日数据源。
- 缺省行为漂移:不配置新键时仍走 jsDelivr,与现状一致(仅 pending 语义为行为变化)。

## 反目标

- 不动降级方向:数据缺失/未覆盖年份的工作日照拦(计费安全,holidays.js 头注释)不变。
- 除「未公布」误报外不弱化任何告警:真实错误(网络不通、5xx、解析失败、**当前年** 404)仍照常告警。

## 方案选择

- **A(选定)单键 `HOLIDAY_CN_SOURCE`,逗号分隔多源按序回退**:逐源 scheme 判型——`http(s)://` 开头即网络模板,否则即本地目录;网络/本地可混排。一个键、admin 展示一列、无交叉校验。
- B(否)显式三键 `HOLIDAY_CN_MODE`+`HOLIDAY_CN_URL`+`HOLIDAY_CN_DIR`:语义更显式但键面大,且要处理 mode 与键的交叉矛盾校验;多源化后键数进一步膨胀。

## 设计细节

### 配置(config.js)

- 新键 `HOLIDAY_CN_SOURCE`(非敏感,任意 env 层可写,可热重载),逗号分隔多值,**1..5 个源**按序回退(上限封顶最坏重试链长度与校验报错体积):
  - 未设置/空值 → 缺省网络源 `https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/{year}.json`;
  - 每源:按逗号切分、两端空白裁剪、空段丢弃;`http://` / `https://` 开头 → 网络源,**必须含 `{year}`**;其余 → 本地源目录,**须绝对路径**(systemd 部署无 cwd 保证);违规即配置错误(启动退出 / reload 保旧)。
  - 网络/本地可混排:本地优先 CDN 兜底(内网省出网),或 CDN 优先本地快照兜底(出口抖动时离线可用)。
- 配置期只校验形态,不做目录存在性 IO(buildConfig 无副作用原则);目录缺失/不可读留给运行期按年处理:当前年 ENOENT → lastError 告警,次年 ENOENT → pending。
- 快照新增 `holidaySource: { sources: [{ type: 'network'|'local', urlTemplate?|dir?, raw }...], raw }`(raw 为逗号串原值):供 admin 展示与 reload 变更比对(比对整串 raw)。

### holidays.js

- `createHolidayCalendar(sources)` 取代现行 `createHolidayCalendar(fetchImpl)` 签名:
  - `sources = [{ type:'network', urlTemplate } | { type:'local', dir }, ...]`(有序);可注入 IO 便于测试(现行 test-holidays.js 注入 fetch,签名同步更新)。
  - 每年拉取 = **按序逐源尝试,首个成功即用**;网络源 → `fetch(urlTemplate.replace('{year}', year), 10s 超时)`,本地源 → 读 `<dir>/<year>.json`;单源失败记入本轮尝试、继续下一源,**全部失败才算该年失败**,错误逐源聚合成一条消息(如 `源1[network]: HTTP 404; 源2[local]: ENOENT`)。
  - 不做「粘住上次成功源」:每日拉取固定从第 1 源按序走——顺序重试最坏代价 (N-1)×10s 超时/天(后台旁路),可接受;省掉一份粘性状态与 admin 解释成本。
- **缓存不回滚**:`years` 里已有的数据任何失败都不动——拉取成功才 set;失败(网络/5xx/解析/404/ENOENT)一律沿用上次成功版本,只记状态。只有进程重启或换源重建才清缓存。告警含义是「数据陈旧化、跟进不到年中调整」,不是「数据没了」。
- **pending 分类**:某年失败(=全部源失败)时按聚合错误判型——**任一源**为非 404/ENOENT 错误(网络/5xx/解析)→ 照旧记 lastError(网络故障要响,不因「某源未公布」静音);**全部源**皆 404/ENOENT,且 `year > 当前年`(刷新时系统年)、**该年无缓存数据**(未公布过的年份)→ 记入 pending 集合,**不进 lastError**;其余失败(含已有缓存年份的全源 404/ENOENT——已发布数据又消失属异常,要告警)照旧 lastError。任一源成功 → 该年成功,移出 pending;lastError 仅同年成功时清除(跨年成功不抹他年告警,单槽位被其他年失败覆盖属既有语义)。
  - 例:jsDelivr 同步滞后 404 + raw 成功 → 成功无告警;本地 404/ENOENT + CDN 网络拒绝 → lastError。
  - 年份翻转即语义翻转:2028-01-01 起 2028 成为当前年,其 404 从 pending 转错误告警——此时仍缺数据确属该响。
  - pending 与 lastError 可并存:pending 年份遇网络故障(非 404)→ lastError 照记(网络问题要告警),pending 不清除。
- `status()` 增 `pending: [年...]` 与 `sources`(有序数组,type + urlTemplate/dir);`offDays`/`ready`/`isOffDay` 语义不变。
- 默认单例(module.exports 展开)改为以缺省 source 构造的实例;`HOLIDAY_CN_URL` 导出去留由 builder 定。

### impersonator.js 接线

- 日历实例由 impersonator 持有(以 `config.holidaySource` 构造),闸门(:881)、赦免(:584)、Retry-After(:534)、status 暴露(:424)各调用点改读持有者,不再引用模块单例热路径。
- reload 比对 `holidaySource.raw`:未变 → 保留实例(避免无谓重拉);已变 → 重建空实例并**立即异步拉取**(不等 24h tick;重建后至数据就绪前闸门按「未知照拦」降级,计费安全)。
- holidayTick 日志:pending 降为 info 措辞(如「2028 未公布,按日历推断」),error 维持 warn。

### 管理页(admin.html)

- 展示数据源列表(config.holidaySource.sources:按序网络模板 / 本地目录,顺序即回退次序)。
- pending 年份中性章(如「2028 未公布」),不亮告警;lastError 维持告警语义(admin.html 现未渲染 lastError,仅暴露——展示随 admin-ux overhaul 现状接入)。
- 面板 offDays 快照消费不变。

### 文档

- `impersonator.env.example`:新键段落(多源示例:纯网络链 jsDelivr/raw/ghproxy、网络+本地混排;同步修订 BACKENDS peak 段 holiday 说明中「经 jsDelivr 拉取」的表述)。
- README / README.en:数据源小节。

### 测试

- test-holidays.js:签名迁移;多源链(首源失败次源成功 → 成功无告警;全源失败 → 聚合错误;网络+本地混排);pending 分类(未来年全源 404/ENOENT → pending 不 lastError;当前年全源 404 → lastError;任一源网络/解析错误 → lastError 不静音;有缓存年全源失败 → lastError 缓存照用;成功清双态);本地源(temp 目录夹具)。10s 超时用 AbortSignal.timeout 实现,不单测超时本身。
- config 测试(test-reload.js):键解析(多值切分/空段丢弃/超 5 源抛错;缺 `{year}` 抛错 / 相对路径抛错 / 空值回退默认 / 快照形态);reload 换源重建、同源保留。
- e2e(锦上添花,非必需):start-impersonator.js 以 `HOLIDAY_CN_SOURCE=<本地夹具目录>` 让 peak-gating spec 离线确定。

## 留给 builder

- holidays.js 内部结构细节(单例兼容、HOLIDAY_CN_URL 常量去留)。
- impersonator.js 持有者形态(模块级 let / 闭包)与调用点迁移方式。
- admin.html 具体渲染位置与样式,随 admin-ux overhaul 现状接入。

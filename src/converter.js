// converter.js — 公共转换门面：合并各协议转换模块的导出（同名以同一实现去重）
module.exports = {
    ...require('./converters/chat'),
    ...require('./converters/shared'),
    ...require('./converters/responses')
};

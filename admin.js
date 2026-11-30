// admin.js
// 管理页面纯函数模块：token 脱敏、JWT 会话、配置脱敏、playground 解析

/**
 * token 掩码展示：完整值不出服务端。
 * - JWT 三段式（两个点）：header 段保留 + payload 整段掩码 + 尾段末4位
 * - 普通值：>8 位前4+...+后4；≤8 位前2+...
 * - 空值返回 null（页面标注"未配置"）
 */
function maskTokenForDisplay(t) {
    if (!t) return null;
    const s = String(t).replace(/^(?:Bearer\s+)?/i, '');
    if (!s) return null;
    const parts = s.split('.');
    if (parts.length === 3 && parts.every(p => p.length > 0)) {
        return `${parts[0]}.***.${parts[2].slice(-4)}`;
    }
    if (s.length <= 8) return s.slice(0, 2) + '...';
    return s.slice(0, 4) + '...' + s.slice(-4);
}

module.exports = { maskTokenForDisplay };

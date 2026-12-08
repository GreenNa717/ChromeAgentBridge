/**
 * 跨后台与页面内容脚本复用的高风险操作检测与敏感模式规则模块（纯逻辑，无平台依赖）
 */

/** 触发高风险保护的中文精确短语列表 */
export const HIGH_RISK_ZH_PHRASES = [
  "立即支付",
  "确认支付",
  "确认付款",
  "支付订单",
  "提交订单",
  "立即下单",
  "去结算",
  "确认转账",
  "立即转账",
  "确认提现",
  "申请提现",
  "立即购买",
  "确认购买",
  "授权登录",
  "确认授权",
  "解除绑定",
  "解绑",
  "注销账号",
  "注销账户",
  "删除账号",
  "删除账户",
  "永久删除",
  "清空数据",
  "重置密码",
];

/** 触发高风险保护的英文词边界正则规则（避免子串误匹配） */
export const HIGH_RISK_EN_PATTERNS = [
  { label: "pay now", regex: /\bpay\s+now\b/i },
  { label: "confirm payment", regex: /\bconfirm\s+payment\b/i },
  { label: "place order", regex: /\bplace\s+order\b/i },
  { label: "submit order", regex: /\bsubmit\s+order\b/i },
  { label: "checkout", regex: /\bcheckout\b/i },
  { label: "purchase", regex: /\bpurchase\b/i },
  { label: "transfer funds", regex: /\b(wire|bank|funds?)\s+transfer\b|\btransfer\s+(funds?|money)\b/i },
  { label: "withdraw", regex: /\bwithdraw(al)?\b/i },
  { label: "delete account", regex: /\b(delete|remove|close|deactivate)\s+(my\s+)?account\b/i },
  { label: "revoke access", regex: /\brevoke\s+access\b/i },
  { label: "grant access", regex: /\bgrant\s+access\b/i },
  { label: "authorize", regex: /\bauthorize\b/i },
];

/** 针对 evaluate 代码执行的高危 API 访问模式规则 */
export const HIGH_RISK_EVAL_PATTERNS = [
  { label: "document.cookie", regex: /\bdocument\s*\.\s*cookie\b/ },
  { label: "web_storage", regex: /\b(localStorage|sessionStorage|indexedDB)\b/ },
  { label: "password_input_access", regex: /password[^\n;]{0,60}\.value\b/i },
  { label: "programmatic_form_submit", regex: /\.\s*(requestSubmit|submit)\s*\(/ },
  { label: "credentials_fetch", regex: /\bcredentials\s*:\s*["']include["']/ },
];

/**
 * 匹配文本中的高风险动作关键词（中文短语 + 英文词边界）
 * @param {string} rawText 待检测文本
 * @returns {string | null} 命中的规则标识，未命中返回 null
 */
export function matchSensitiveText(rawText) {
  const text = String(rawText || "");
  if (!text.trim()) return null;
  const hay = text.toLowerCase();
  for (const kw of HIGH_RISK_ZH_PHRASES) {
    if (hay.includes(kw.toLowerCase())) return kw;
  }
  for (const rule of HIGH_RISK_EN_PATTERNS) {
    if (rule.regex.test(text)) return rule.label;
  }
  return null;
}

/**
 * 匹配 JS 求值代码中的高危 API 或表单提交模式
 * @param {string} expression JS 表达式或代码块
 * @returns {string | null} 命中的模式标识，未命中返回 null
 */
export function matchSensitiveEvalCode(expression) {
  const code = String(expression || "");
  if (!code.trim()) return null;
  for (const rule of HIGH_RISK_EVAL_PATTERNS) {
    if (rule.regex.test(code)) return rule.label;
  }
  return null;
}

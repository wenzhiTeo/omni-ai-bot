/**
 * Decides whether a chat message goes to the hard (reasoning) model instead of
 * the fast default. Cheap heuristics only: no extra model call per message.
 */

// Long questions are usually detailed problems, not chit-chat
const LONG_TEXT_CHARS = 400;

const HARD_PATTERNS = [
    // Asked for explicitly
    /深度思考|认真想|仔细想|好好想|\/think\b/i,
    // Chinese metaphysics: needs careful multi-step reasoning
    /八字|命盘|排盘|紫微|奇门|六爻|大运|流年|五行.{0,6}(?:分析|喜忌|旺衰)|十神/,
    // Code and debugging
    /```|代码|编程|报错|debug|\bbug\b|堆栈|stack ?trace|traceback|\bsql\b|正则|regex|算法|exception/i,
    // Maths and logic
    /证明|推导|方程|微积分|概率.{0,4}(?:计算|题)|数学题|逻辑题|\bprove\b|\bequation\b/i,
    // Asking for in-depth analysis
    /详细(?:分析|解释|说明)|深入分析|帮我分析|一步一?步|step[- ]by[- ]step|原理是|利弊|优缺点|explain why/i,
];

/**
 * @param {string} [text] the user's own message (not the ambient context around it)
 * @returns {boolean}
 */
export function isHardRequest(text) {
    const value = text?.trim() ?? "";
    if (!value) return false;
    if (value.length >= LONG_TEXT_CHARS) return true;
    return HARD_PATTERNS.some((pattern) => pattern.test(value));
}

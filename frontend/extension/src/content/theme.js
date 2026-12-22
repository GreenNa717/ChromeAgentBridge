/**
 * 页面 HUD 统一样式表构建模块（复用 `shared/themes.js` 设计 Token）
 *
 * 职责说明：
 * 1. 基于共享主题注册表生成 Shadow DOM 内纯平简洁 CSS，彻底杜绝炫光、阴影波纹等花哨特效。
 * 2. 支持动态注入主题色、强调色、字号缩放与圆角参数，并保持卡片/按钮充足留白和居中对齐。
 */

import { THEME_PRESETS, resolveAppearanceTokens } from "../../../../shared/themes.js";

/** HUD 顶部/底部停靠栏高度 */
export const BAR_HEIGHT = 44;
/** HUD 右侧停靠栏宽度 */
export const SIDEBAR_WIDTH = 288;

export { THEME_PRESETS, resolveAppearanceTokens };

/**
 * 构建注入 Shadow DOM 的统一 HUD 样式表
 * @returns {string} CSS 字符串
 */
export function buildHudStylesheet() {
  const def = THEME_PRESETS.dark;
  return `
    :host {
      all: initial;
      display: block !important;
      position: fixed !important;
      inset: 0 !important;
      z-index: 2147483647 !important;
      pointer-events: none !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      --bab-bg: ${def.bg};
      --bab-surface: ${def.surface};
      --bab-surface-hover: ${def.surfaceHover};
      --bab-border: ${def.border};
      --bab-text: ${def.text};
      --bab-muted: ${def.muted};
      --bab-accent: ${def.accent};
      --bab-radius: 8px;
      --bab-scale: 1;
      --bab-gap: 10px;
    }
    * { box-sizing: border-box; }

    /* 基础元素定位框（简洁实线边框，无特效） */
    #bab-highlight {
      position: fixed;
      pointer-events: none;
      border: 2px solid var(--bab-accent);
      border-radius: 6px;
      background: rgba(37, 99, 235, 0.08);
      opacity: 0;
    }
    #bab-highlight.visible { opacity: 1; }

    #bab-highlight-badge {
      position: absolute;
      left: 0;
      top: -24px;
      background: var(--bab-accent);
      color: #ffffff;
      font-size: calc(11px * var(--bab-scale));
      font-weight: 600;
      line-height: 1;
      padding: 4px 8px;
      border-radius: 4px;
      white-space: nowrap;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }

    /* Set-of-Mark 截图临时视觉编号层 */
    #bab-som-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      display: none;
    }
    #bab-som-layer.visible { display: block; }
    .bab-som-box {
      position: fixed;
      border: 1.5px solid #dc2626;
      background: rgba(220, 38, 38, 0.06);
      border-radius: 3px;
    }
    .bab-som-tag {
      position: absolute;
      top: -15px;
      left: -1px;
      background: #dc2626;
      color: #ffffff;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      font-weight: 700;
      line-height: 1;
      padding: 2px 5px;
      border-radius: 3px;
      white-space: nowrap;
    }

    /* 简洁持久虚拟光标 */
    #bab-cursor {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      opacity: 0;
      transform: translate3d(120px, 120px, 0);
      transition: transform 120ms linear;
      display: flex;
      align-items: flex-start;
      gap: 4px;
    }
    #bab-cursor.dragging { transition: none; }
    #bab-cursor.visible { opacity: 1; }
    #bab-cursor.paused { opacity: 0.72; }

    #bab-cursor-tag {
      margin-top: 14px;
      padding: 3px 8px;
      border-radius: 4px;
      background: var(--bab-bg);
      border: 1px solid var(--bab-border);
      color: var(--bab-text);
      font-size: calc(10px * var(--bab-scale));
      font-weight: 600;
      white-space: nowrap;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }
    #bab-cursor.paused #bab-cursor-tag {
      border-color: #d97706;
      color: #d97706;
    }

    /* 停靠状态栏 / 侧栏 */
    #bab-hud {
      position: fixed;
      pointer-events: auto;
      background: var(--bab-bg);
      color: var(--bab-text);
      font-size: calc(12px * var(--bab-scale));
      display: flex;
      z-index: 2147483647;
    }
    #bab-hud.hidden { display: none; }

    #bab-hud.dock-bottom {
      left: 0;
      right: 0;
      bottom: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      gap: var(--bab-gap);
      border-top: 1px solid var(--bab-border);
    }

    #bab-hud.dock-top {
      left: 0;
      right: 0;
      top: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 16px;
      gap: var(--bab-gap);
      border-bottom: 1px solid var(--bab-border);
    }

    #bab-hud.dock-right {
      top: 0;
      right: 0;
      bottom: 0;
      width: ${SIDEBAR_WIDTH}px;
      flex-direction: column;
      align-items: stretch;
      border-left: 1px solid var(--bab-border);
    }

    #bab-hud-main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
      flex: 1;
    }
    #bab-hud.dock-right #bab-hud-main {
      flex-direction: column;
      align-items: center;
      text-align: center;
      flex: 0 0 auto;
      padding: 16px;
      border-bottom: 1px solid var(--bab-border);
      gap: 8px;
    }

    .bab-title-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      font-weight: 600;
      font-size: calc(12px * var(--bab-scale));
      color: var(--bab-text);
      flex-shrink: 0;
    }

    .bab-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #64748b;
      flex-shrink: 0;
    }
    .bab-dot.idle { background: #16a34a; }
    .bab-dot.working, .bab-dot.thinking { background: var(--bab-accent); }
    .bab-dot.done { background: #0284c7; }
    .bab-dot.paused { background: #d97706; }
    .bab-dot.error { background: #dc2626; }
    .bab-dot.offline { background: #64748b; }

    #bab-current-msg {
      font-size: calc(12px * var(--bab-scale));
      color: var(--bab-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    #bab-hud.dock-right #bab-current-msg {
      white-space: normal;
      word-break: break-word;
      line-height: 1.5;
      text-align: center;
    }

    .bab-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: var(--bab-gap);
      flex-shrink: 0;
    }
    #bab-hud.dock-right .bab-actions {
      padding: 14px;
      border-bottom: 1px solid var(--bab-border);
      flex-wrap: wrap;
    }

    .bab-btn {
      border: 1px solid var(--bab-border);
      background: var(--bab-surface);
      color: var(--bab-text);
      font-size: calc(11px * var(--bab-scale));
      padding: 6px 12px;
      border-radius: calc(var(--bab-radius) - 2px);
      cursor: pointer;
      line-height: 1.2;
      white-space: nowrap;
      text-align: center;
    }
    .bab-btn:hover { background: var(--bab-surface-hover); }
    .bab-btn.pause { border-color: #d97706; color: #d97706; }
    .bab-btn.resume { border-color: #16a34a; color: #16a34a; }

    #bab-log-panel {
      display: none;
      flex-direction: column;
      gap: 8px;
      padding: 14px 16px;
      overflow-y: auto;
    }
    #bab-hud.dock-right #bab-log-panel {
      display: flex;
      flex: 1;
    }
    #bab-hud.dock-bottom #bab-log-panel.open {
      display: flex;
      position: fixed;
      right: 16px;
      bottom: ${BAR_HEIGHT + 10}px;
      width: 360px;
      max-height: 240px;
      background: var(--bab-bg);
      border: 1px solid var(--bab-border);
      border-radius: var(--bab-radius);
    }
    #bab-hud.dock-top #bab-log-panel.open {
      display: flex;
      position: fixed;
      right: 16px;
      top: ${BAR_HEIGHT + 10}px;
      width: 360px;
      max-height: 240px;
      background: var(--bab-bg);
      border: 1px solid var(--bab-border);
      border-radius: var(--bab-radius);
    }

    .bab-log-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: calc(11px * var(--bab-scale));
      color: var(--bab-muted);
      margin-bottom: 4px;
    }

    .bab-log-item {
      display: flex;
      gap: 8px;
      font-size: calc(11px * var(--bab-scale));
      line-height: 1.45;
      color: var(--bab-text);
    }
    .bab-log-ts {
      color: var(--bab-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      flex-shrink: 0;
    }
    .bab-log-text { word-break: break-word; }
  `;
}

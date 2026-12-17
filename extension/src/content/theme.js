/**
 * 页面 HUD 与高亮样式主题模块
 *
 * 职责说明：
 * 1. 定义深色/浅色主题预设及默认强调色，保持与弹窗统一样式体系。
 * 2. 生成 Shadow DOM 内使用的纯平简洁 CSS（无炫光、无呼吸脉冲、无波纹特效），确保充足留白与文本居中。
 */

/** HUD 停靠栏高度（顶部/底部模式） */
export const BAR_HEIGHT = 40;
/** HUD 右侧栏宽度（右侧停靠模式） */
export const SIDEBAR_WIDTH = 280;

/** 主题预设配色表 */
export const HUD_THEME_PRESETS = {
  dark: {
    bg: "#0f172a",
    surface: "#1e293b",
    border: "#334155",
    text: "#f8fafc",
    muted: "#94a3b8",
    btnBg: "#1e293b",
    btnHover: "#334155",
  },
  light: {
    bg: "#ffffff",
    surface: "#f8fafc",
    border: "#cbd5e1",
    text: "#0f172a",
    muted: "#475569",
    btnBg: "#f1f5f9",
    btnHover: "#e2e8f0",
  },
};

/**
 * 构建注入 Shadow DOM 的统一样式表文本
 * @returns {string} CSS 文本
 */
export function buildHudStylesheet() {
  return `
    :host {
      all: initial;
      display: block !important;
      position: fixed !important;
      inset: 0 !important;
      z-index: 2147483647 !important;
      pointer-events: none !important;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
      --cab-bg: ${HUD_THEME_PRESETS.dark.bg};
      --cab-surface: ${HUD_THEME_PRESETS.dark.surface};
      --cab-border: ${HUD_THEME_PRESETS.dark.border};
      --cab-text: ${HUD_THEME_PRESETS.dark.text};
      --cab-muted: ${HUD_THEME_PRESETS.dark.muted};
      --cab-btn-bg: ${HUD_THEME_PRESETS.dark.btnBg};
      --cab-btn-hover: ${HUD_THEME_PRESETS.dark.btnHover};
      --cab-accent: #2563eb;
    }
    * { box-sizing: border-box; }

    /* 基础元素定位框（简洁实线边框，无霓虹炫光特效） */
    #cab-highlight {
      position: fixed;
      pointer-events: none;
      border: 2px solid var(--cab-accent);
      border-radius: 6px;
      background: rgba(37, 99, 235, 0.08);
      opacity: 0;
      transition: opacity 100ms ease;
    }
    #cab-highlight.visible { opacity: 1; }

    /* Set-of-Mark 截图临时视觉编号层 */
    #cab-som-layer {
      position: fixed;
      inset: 0;
      pointer-events: none;
      display: none;
    }
    #cab-som-layer.visible { display: block; }
    .cab-som-box {
      position: fixed;
      border: 1.5px solid #ef4444;
      background: rgba(239, 68, 68, 0.06);
      border-radius: 3px;
    }
    .cab-som-tag {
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

    #cab-highlight-badge {
      position: absolute;
      left: 0;
      top: -24px;
      background: var(--cab-accent);
      color: #ffffff;
      font-size: 11px;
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

    /* 持久虚拟光标（简洁提示，无投影炫光） */
    #cab-cursor {
      position: fixed;
      top: 0;
      left: 0;
      pointer-events: none;
      opacity: 0;
      transform: translate3d(120px, 120px, 0);
      transition: transform 140ms ease-out, opacity 120ms ease;
      display: flex;
      align-items: flex-start;
      gap: 4px;
    }
    #cab-cursor.dragging { transition: none; }
    #cab-cursor.visible { opacity: 1; }
    #cab-cursor.paused { opacity: 0.72; }

    #cab-cursor-tag {
      margin-top: 14px;
      padding: 3px 8px;
      border-radius: 4px;
      background: var(--cab-bg);
      border: 1px solid var(--cab-border);
      color: var(--cab-text);
      font-size: 10px;
      font-weight: 600;
      white-space: nowrap;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: center;
    }
    #cab-cursor.paused #cab-cursor-tag {
      border-color: #d97706;
      color: #d97706;
    }

    /* 停靠状态栏 / 侧栏 */
    #cab-hud {
      position: fixed;
      pointer-events: auto;
      background: var(--cab-bg);
      color: var(--cab-text);
      font-size: 12px;
      display: flex;
      z-index: 2147483647;
    }
    #cab-hud.hidden { display: none; }

    #cab-hud.dock-bottom {
      left: 0;
      right: 0;
      bottom: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      gap: 12px;
      border-top: 1px solid var(--cab-border);
    }

    #cab-hud.dock-top {
      left: 0;
      right: 0;
      top: 0;
      height: ${BAR_HEIGHT}px;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      padding: 0 14px;
      gap: 12px;
      border-bottom: 1px solid var(--cab-border);
    }

    #cab-hud.dock-right {
      top: 0;
      right: 0;
      bottom: 0;
      width: ${SIDEBAR_WIDTH}px;
      flex-direction: column;
      align-items: stretch;
      border-left: 1px solid var(--cab-border);
    }

    #cab-hud-main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
      flex: 1;
    }
    #cab-hud.dock-right #cab-hud-main {
      flex-direction: column;
      align-items: center;
      text-align: center;
      flex: 0 0 auto;
      padding: 14px;
      border-bottom: 1px solid var(--cab-border);
      gap: 8px;
    }

    .cab-title-wrap {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      font-weight: 600;
      font-size: 12px;
      color: var(--cab-text);
      flex-shrink: 0;
    }

    .cab-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #64748b;
      flex-shrink: 0;
    }
    .cab-dot.idle { background: #16a34a; }
    .cab-dot.working, .cab-dot.thinking { background: var(--cab-accent); }
    .cab-dot.done { background: #0284c7; }
    .cab-dot.paused { background: #d97706; }
    .cab-dot.error { background: #dc2626; }
    .cab-dot.offline { background: #64748b; }

    #cab-current-msg {
      font-size: 12px;
      color: var(--cab-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }
    #cab-hud.dock-right #cab-current-msg {
      white-space: normal;
      word-break: break-word;
      line-height: 1.5;
      text-align: center;
    }

    .cab-actions {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      flex-shrink: 0;
    }
    #cab-hud.dock-right .cab-actions {
      padding: 12px;
      border-bottom: 1px solid var(--cab-border);
      flex-wrap: wrap;
    }

    .cab-btn {
      border: 1px solid var(--cab-border);
      background: var(--cab-btn-bg);
      color: var(--cab-text);
      font-size: 11px;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      line-height: 1.2;
      white-space: nowrap;
      text-align: center;
    }
    .cab-btn:hover { background: var(--cab-btn-hover); }
    .cab-btn.pause { border-color: #d97706; color: #d97706; }
    .cab-btn.resume { border-color: #16a34a; color: #16a34a; }

    #cab-log-panel {
      display: none;
      flex-direction: column;
      gap: 6px;
      padding: 12px 14px;
      overflow-y: auto;
    }
    #cab-hud.dock-right #cab-log-panel {
      display: flex;
      flex: 1;
    }
    #cab-hud.dock-bottom #cab-log-panel.open {
      display: flex;
      position: fixed;
      right: 14px;
      bottom: ${BAR_HEIGHT + 8}px;
      width: 360px;
      max-height: 240px;
      background: var(--cab-bg);
      border: 1px solid var(--cab-border);
      border-radius: 8px;
    }
    #cab-hud.dock-top #cab-log-panel.open {
      display: flex;
      position: fixed;
      right: 14px;
      top: ${BAR_HEIGHT + 8}px;
      width: 360px;
      max-height: 240px;
      background: var(--cab-bg);
      border: 1px solid var(--cab-border);
      border-radius: 8px;
    }

    .cab-log-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
      color: var(--cab-muted);
      margin-bottom: 4px;
    }

    .cab-log-item {
      display: flex;
      gap: 8px;
      font-size: 11px;
      line-height: 1.4;
      color: var(--cab-text);
    }
    .cab-log-ts {
      color: var(--cab-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      flex-shrink: 0;
    }
    .cab-log-text { word-break: break-word; }
  `;
}

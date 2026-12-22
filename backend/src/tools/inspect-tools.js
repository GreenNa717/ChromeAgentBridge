/**
 * 页面感知与截图类 MCP 工具模块（共 3 个工具）
 * 包含：browser_snapshot、browser_get_text、browser_screenshot。
 */

import { z } from "zod";
import { browserSchemaField, errorResult, toolName, withToolErrorHandling } from "./registry.js";

/**
 * 注册页面结构快照、可见文本读取与局部放大/标注截图工具组
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../core/agent-session.js").AgentSession} session 会话代理实例
 */
export function registerInspectTools(server, session) {
  server.tool(
    toolName("snapshot"),
    "Capture interactive elements (uid e1, e2... including open Shadow DOM and nested iframes), scrollable containers (uid s1, s2...), page metadata, and visible text excerpt from a browser tab.",
    {
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      maxElements: z.number().int().min(10).max(500).optional().describe("Max interactive elements to return (default 180)"),
      includeText: z.boolean().optional().describe("Include visible page text excerpt (default true unless compact=true)"),
      viewportOnly: z.boolean().optional().describe("Only collect elements intersecting the current viewport (default false)"),
      compact: z.boolean().optional().describe("Return token-efficient semantic summary omitting pixel rects (default false)"),
      browser: browserSchemaField,
    },
    ({ tabId, maxElements, includeText, viewportOnly, compact, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("snapshot", {
          tabId,
          maxElements: maxElements ?? 180,
          includeText: includeText ?? !(compact ?? false),
          viewportOnly: viewportOnly ?? false,
          compact: compact ?? false,
          browser,
        })
      )
  );

  server.tool(
    toolName("get_text"),
    "Read visible text from the whole page or a specific CSS selector (supports '>>>' Shadow DOM piercing).",
    {
      selector: z.string().optional().describe("Optional CSS selector to read text from"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when reading from an iframe"),
      maxLength: z.number().int().min(200).max(50000).optional().describe("Max characters to return (default 12000)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ selector, frameId, maxLength, tabId, browser }) =>
      withToolErrorHandling(() =>
        session.callExtension("get_text", {
          selector,
          frameId,
          maxLength: maxLength ?? 12000,
          tabId,
          browser,
        })
      )
  );

  server.tool(
    toolName("screenshot"),
    "Capture a visible screenshot or full-page screenshot of the browser tab, optionally cropped to a uid/selector/clip box or overlaid with Set-of-Mark annotations.",
    {
      tabId: z.number().int().optional().describe("Optional tab ID"),
      uid: z.string().optional().describe("Crop screenshot to this element uid"),
      selector: z.string().optional().describe("Crop screenshot to this CSS selector"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when cropping by CSS selector"),
      clip: z
        .object({
          x: z.number(),
          y: z.number(),
          width: z.number().positive(),
          height: z.number().positive(),
        })
        .optional()
        .describe("Explicit viewport CSS pixel crop box"),
      padding: z.number().min(0).max(100).optional().describe("Extra pixel padding around cropped element (default 8)"),
      scale: z.number().min(1).max(4).optional().describe("Upscale factor for cropped region (default 2 when cropping, 1 otherwise)"),
      format: z.enum(["jpeg", "png"]).optional().describe("Image format (default png when cropping, jpeg otherwise)"),
      quality: z.number().int().min(20).max(100).optional().describe("JPEG quality 20-100 (default 85)"),
      hideOverlay: z.boolean().optional().describe("Temporarily hide the HUD overlay during capture"),
      annotate: z.boolean().optional().describe("Overlay Set-of-Mark uid badges on visible interactive elements during capture"),
      fullPage: z.boolean().optional().describe("Capture the entire scrollable page via CDP Page.captureScreenshot"),
      autoDetach: z.boolean().optional().describe("Automatically detach temporary CDP debugger after fullPage screenshot (default true)"),
      browser: browserSchemaField,
    },
    async (params) => {
      try {
        const res = await session.callExtension("screenshot", params, params.fullPage ? 35000 : undefined);
        return {
          content: [
            { type: "image", data: res.base64, mimeType: res.mimeType },
            {
              type: "text",
              text: JSON.stringify({
                tabId: res.tabId,
                title: res.title,
                url: res.url,
                cropped: res.cropped,
                annotated: Boolean(res.annotated),
                fullPage: Boolean(res.fullPage),
                clip: res.clip,
                scale: res.scale,
                width: res.width,
                height: res.height,
              }),
            },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}

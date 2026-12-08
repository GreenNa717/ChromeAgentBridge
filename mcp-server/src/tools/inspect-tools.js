/**
 * 页面感知与截图类 MCP 工具模块
 * 包含：chrome_snapshot、chrome_get_text、chrome_screenshot。
 */

import { z } from "zod";
import { browserSchemaField, errorResult, withToolErrorHandling } from "./registry.js";

/**
 * 注册页面结构读取、文本提取与局部放大截图工具
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server MCP 服务实例
 * @param {import("../bridge/ws-hub.js").BridgeHubManager} hub 桥接管理实例
 */
export function registerInspectTools(server, hub) {
  server.tool(
    "chrome_snapshot",
    "Capture interactive elements (uid e1, e2... including open Shadow DOM), scrollable containers (uid s1, s2...), page metadata, and visible text excerpt from a browser tab. Use compact=true for a token-efficient accessibility-like tree.",
    {
      tabId: z.number().int().optional().describe("Optional tab ID; defaults to active/last controlled tab"),
      maxElements: z.number().int().min(10).max(500).optional().describe("Max interactive elements to return (default 180)"),
      includeText: z.boolean().optional().describe("Include visible page text excerpt (default true unless compact=true)"),
      viewportOnly: z.boolean().optional().describe("Only collect elements intersecting the current viewport to reduce token usage (default false)"),
      compact: z.boolean().optional().describe("Return token-efficient semantic summary omitting pixel rects and empty metadata (default false)"),
      browser: browserSchemaField,
    },
    ({ tabId, maxElements, includeText, viewportOnly, compact, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("snapshot", {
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
    "chrome_get_text",
    "Read visible text from the whole page or a specific CSS selector.",
    {
      selector: z.string().optional().describe("Optional CSS selector to read text from"),
      frameId: z.number().int().optional().describe("Optional iframe frameId when reading from an iframe"),
      maxLength: z.number().int().min(200).max(50000).optional().describe("Max characters to return (default 12000)"),
      tabId: z.number().int().optional().describe("Optional tab ID"),
      browser: browserSchemaField,
    },
    ({ selector, frameId, maxLength, tabId, browser }) =>
      withToolErrorHandling(() =>
        hub.callExtension("get_text", {
          selector,
          frameId,
          maxLength: maxLength ?? 12000,
          tabId,
          browser,
        })
      )
  );

  server.tool(
    "chrome_screenshot",
    "Capture a visible screenshot or full-page screenshot of the browser tab, optionally cropped to a uid, CSS selector, or clip box and upscaled for tiny text.",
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
      scale: z.number().min(1).max(4).optional().describe("Upscale factor for cropped region (default 2 when cropping, 1 for full viewport)"),
      format: z.enum(["jpeg", "png"]).optional().describe("Image format (default png when cropping, jpeg for full viewport)"),
      quality: z.number().int().min(20).max(100).optional().describe("JPEG quality 20-100 (default 85)"),
      hideOverlay: z.boolean().optional().describe("Temporarily hide the HUD overlay during capture (default true when cropping or fullPage)"),
      annotate: z.boolean().optional().describe("Overlay temporary Set-of-Mark uid badges (e1, e2...) on visible interactive elements during capture for visual grounding (default false)"),
      fullPage: z.boolean().optional().describe("Capture the entire scrollable page via CDP Page.captureScreenshot (ignored if uid/selector/clip is provided)"),
      autoDetach: z.boolean().optional().describe("Automatically detach temporary CDP debugger after fullPage screenshot (default true)"),
      browser: browserSchemaField,
    },
    async (params) => {
      try {
        const res = await hub.callExtension("screenshot", params, params.fullPage ? 35000 : undefined);
        return {
          content: [
            {
              type: "image",
              data: res.base64,
              mimeType: res.mimeType,
            },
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

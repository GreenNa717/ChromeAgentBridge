/**
 * 页面截图与 OffscreenCanvas 裁剪放大模块
 *
 * 负责调用 `chrome.tabs.captureVisibleTab` 截取可见视口，并在需要局部裁剪时
 * 使用 `OffscreenCanvas` 裁剪目标区域（兼容跨 iframe 偏移）与高倍清晰放大输出。
 */

import { captureCdpFullPageScreenshot } from "./cdp-inspect.js";

/**
 * 将二进制 ArrayBuffer 高效转换为 Base64 字符串
 * @param {ArrayBuffer} buffer 图像二进制缓冲区
 * @returns {string} Base64 编码字符串
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 32768;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

/**
 * 根据 CSS 裁剪区域与 DPR 对原始截图进行裁剪和倍率放大
 * @param {string} dataUrl `captureVisibleTab` 返回的 Data URL
 * @param {{ x: number, y: number, width: number, height: number }} clip CSS 像素裁剪框
 * @param {number} dpr 设备像素比
 * @param {number} scale 放大倍数（1~4）
 * @param {"png" | "jpeg"} format 输出格式
 * @param {number} quality JPEG 压缩质量（20~100）
 * @returns {Promise<{ base64: string, mimeType: string, width: number, height: number }>}
 */
async function cropAndScaleDataUrl(dataUrl, clip, dpr, scale, format, quality) {
  const response = await fetch(dataUrl);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  try {
    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(clip.x * dpr)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(clip.y * dpr)));
    const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(clip.width * dpr)));
    const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(clip.height * dpr)));

    const outW = Math.max(1, Math.min(4096, Math.round(sw * scale)));
    const outH = Math.max(1, Math.min(4096, Math.round(sh * scale)));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext("2d");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);

    const mimeType = format === "png" ? "image/png" : "image/jpeg";
    const outBlob = await canvas.convertToBlob({
      type: mimeType,
      quality: format === "png" ? undefined : Math.max(0.2, Math.min(1, quality / 100)),
    });
    const buffer = await outBlob.arrayBuffer();
    return {
      base64: arrayBufferToBase64(buffer),
      mimeType,
      width: outW,
      height: outH,
    };
  } finally {
    bitmap.close();
  }
}

/**
 * 截取指定标签页的整页视口或局部放大区域（支持跨 iframe 元素裁剪）
 * @param {chrome.tabs.Tab} tab 目标标签页对象
 * @param {Record<string, any>} params 截图参数（含解析后的 localUid/frameId）
 * @param {{ x: number, y: number }} frameOffset 子 frame 相对顶层视口偏移
 * @param {(tabId: number, msg: any, allowInject?: boolean, frameId?: number) => Promise<any>} sendToTab 内容脚本通信函数
 * @param {() => Record<string, any>} getHudSnapshot HUD 快照获取函数
 * @returns {Promise<Record<string, any>>} 截图结果载荷
 */
export async function captureTabScreenshot(tab, params, frameOffset, sendToTab, getHudSnapshot) {
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await new Promise((r) => setTimeout(r, 50));
  }

  const hasClip = Boolean(params.uid || params.selector || params.clip);
  const isFullPage = Boolean(params.fullPage) && !hasClip;
  const shouldAnnotate = Boolean(params.annotate) && !hasClip && !isFullPage;
  const format = params.format || (hasClip ? "png" : "jpeg");
  const quality = params.quality ?? 85;
  const scale = params.scale ?? (hasClip ? 2 : 1);
  const targetFrameId = typeof params.frameId === "number" ? params.frameId : 0;

  let clipInfo = null;
  if (hasClip) {
    const rectRes = await sendToTab(
      tab.id,
      {
        type: "dom_action",
        action: "get_rect",
        params: {
          uid: params.uid,
          selector: params.selector,
          clip: params.clip,
          padding: params.padding ?? 8,
        },
        hudSnapshot: targetFrameId === 0 ? getHudSnapshot() : undefined,
      },
      true,
      targetFrameId
    );
    if (rectRes && rectRes.__error) throw new Error(rectRes.__error);
    clipInfo = {
      ...rectRes,
      x: Math.max(0, (rectRes.x || 0) + (frameOffset?.x || 0)),
      y: Math.max(0, (rectRes.y || 0) + (frameOffset?.y || 0)),
    };
  }

  let annotatedCount = 0;
  if (shouldAnnotate) {
    const annRes = await sendToTab(
      tab.id,
      {
        type: "dom_action",
        action: "set_annotation_badges",
        params: { enabled: true },
      },
      true,
      0
    ).catch(() => null);
    annotatedCount = annRes?.count || 0;
  }

  const shouldHideOverlay = params.hideOverlay ?? (hasClip || isFullPage || shouldAnnotate);
  if (shouldHideOverlay) {
    await sendToTab(
      tab.id,
      {
        type: "dom_action",
        action: "set_overlay_hidden",
        params: { hidden: true, keepAnnotations: shouldAnnotate },
      },
      true,
      0
    ).catch(() => {});
  }

  if (isFullPage) {
    try {
      const fullRes = await captureCdpFullPageScreenshot(tab.id, {
        format,
        quality,
        autoDetach: params.autoDetach,
      });
      return {
        tabId: tab.id,
        title: tab.title,
        url: tab.url,
        cropped: false,
        fullPage: true,
        mimeType: fullRes.mimeType,
        base64: fullRes.base64,
      };
    } finally {
      if (shouldHideOverlay) {
        sendToTab(
          tab.id,
          {
            type: "dom_action",
            action: "set_overlay_hidden",
            params: { hidden: false, keepAnnotations: false },
          },
          false,
          0
        ).catch(() => {});
      }
    }
  }

  let rawDataUrl;
  try {
    const captureFormat = hasClip || format === "png" ? "png" : "jpeg";
    const captureOpts =
      captureFormat === "jpeg" ? { format: "jpeg", quality } : { format: "png" };
    rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, captureOpts);
  } finally {
    if (shouldAnnotate) {
      sendToTab(
        tab.id,
        {
          type: "dom_action",
          action: "set_annotation_badges",
          params: { enabled: false },
        },
        false,
        0
      ).catch(() => {});
    }
    if (shouldHideOverlay) {
      sendToTab(
        tab.id,
        {
          type: "dom_action",
          action: "set_overlay_hidden",
          params: { hidden: false, keepAnnotations: shouldAnnotate },
        },
        false,
        0
      ).catch(() => {});
    }
  }

  if (hasClip && clipInfo) {
    const cropped = await cropAndScaleDataUrl(
      rawDataUrl,
      clipInfo,
      clipInfo.dpr || 1,
      Math.max(1, Math.min(4, scale)),
      format,
      quality
    );
    return {
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
      cropped: true,
      clip: clipInfo,
      scale,
      width: cropped.width,
      height: cropped.height,
      mimeType: cropped.mimeType,
      base64: cropped.base64,
    };
  }

  const commaIdx = rawDataUrl.indexOf(",");
  const base64 = commaIdx !== -1 ? rawDataUrl.slice(commaIdx + 1) : rawDataUrl;
  return {
    tabId: tab.id,
    title: tab.title,
    url: tab.url,
    cropped: false,
    annotated: shouldAnnotate && annotatedCount > 0,
    annotatedCount,
    mimeType: format === "png" ? "image/png" : "image/jpeg",
    base64,
  };
}

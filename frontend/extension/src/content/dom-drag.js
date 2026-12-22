/**
 * 页面内容脚本拖拽坐标解析与平滑插值拖拽模块
 */

import { ensureInViewport, makeMouseEventInit, makePointerEventInit, sleep } from "./dom-events.js";

/**
 * 解析拖拽起点与终点元素及其视口中心坐标
 * @param {import("./snapshot.js").SnapshotCollector} snapshot 快照解析器
 * @param {import("./hud.js").HudOverlayController} hud HUD 控制器
 * @param {Record<string, any>} params 拖拽参数
 * @returns {{ sourceEl: Element, targetEl: Element, sx: number, sy: number, tx: number, ty: number }}
 */
export function resolveDragEndpoints(snapshot, hud, params) {
  let sourceEl;
  let sx;
  let sy;
  if (params.fromUid || params.fromSelector) {
    sourceEl = snapshot.resolveTarget({ uid: params.fromUid, selector: params.fromSelector });
    const sRect = ensureInViewport(sourceEl);
    sx = sRect.left + sRect.width / 2 + (params.fromOffsetX || 0);
    sy = sRect.top + sRect.height / 2 + (params.fromOffsetY || 0);
    hud.highlightElement(sourceEl, `DRAG · ${params.label || snapshot.getElementLabel(sourceEl)}`);
  } else if (typeof params.fromX === "number" && typeof params.fromY === "number") {
    sx = params.fromX;
    sy = params.fromY;
    sourceEl = document.elementFromPoint(sx, sy) || document.body;
  } else {
    throw new Error("Provide fromUid, fromSelector, or (fromX, fromY).");
  }

  let targetEl = null;
  let tx;
  let ty;
  if (params.toUid || params.toSelector) {
    targetEl = snapshot.resolveTarget({ uid: params.toUid, selector: params.toSelector });
    const tRect = targetEl.getBoundingClientRect();
    tx = tRect.left + tRect.width / 2 + (params.toOffsetX || 0);
    ty = tRect.top + tRect.height / 2 + (params.toOffsetY || 0);
  } else if (typeof params.toX === "number" && typeof params.toY === "number") {
    tx = params.toX;
    ty = params.toY;
    targetEl = document.elementFromPoint(tx, ty) || document.body;
  } else if (typeof params.offsetX === "number" || typeof params.offsetY === "number") {
    tx = sx + (params.offsetX || 0);
    ty = sy + (params.offsetY || 0);
    targetEl = document.elementFromPoint(tx, ty) || document.body;
  } else {
    throw new Error("Provide toUid, toSelector, (toX, toY), or (offsetX, offsetY).");
  }

  return { sourceEl, targetEl, sx, sy, tx, ty };
}

/**
 * 执行插值鼠标拖拽及 HTML5 DragEvent 派发
 * @param {import("./snapshot.js").SnapshotCollector} snapshot 快照解析器
 * @param {import("./hud.js").HudOverlayController} hud HUD 控制器
 * @param {Record<string, any>} params 拖拽参数
 * @returns {Promise<Record<string, any>>}
 */
export async function executeDragInteraction(snapshot, hud, params) {
  const steps = Math.max(2, Math.min(60, params.steps ?? 10));
  const durationMs = Math.max(40, Math.min(3000, params.durationMs ?? 140));
  const { sourceEl, targetEl, sx, sy, tx, ty } = resolveDragEndpoints(snapshot, hud, params);

  hud.moveCursorTo(sx, sy, `DRAG · ${params.label || snapshot.getElementLabel(sourceEl)}`, true);

  sourceEl.dispatchEvent(new PointerEvent("pointerover", makePointerEventInit(sx, sy)));
  sourceEl.dispatchEvent(new MouseEvent("mouseover", makeMouseEventInit(sx, sy)));
  sourceEl.dispatchEvent(new PointerEvent("pointerdown", makePointerEventInit(sx, sy, { button: 0, buttons: 1 })));
  sourceEl.dispatchEvent(new MouseEvent("mousedown", makeMouseEventInit(sx, sy, { button: 0, buttons: 1 })));

  const isHtml5Drag = sourceEl.getAttribute?.("draggable") === "true" || sourceEl.draggable === true;
  let dataTransfer = null;
  if (isHtml5Drag && typeof DataTransfer === "function") {
    try {
      dataTransfer = new DataTransfer();
      sourceEl.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, clientX: sx, clientY: sy, dataTransfer })
      );
    } catch {
      dataTransfer = null;
    }
  }

  const stepDelay = Math.max(5, Math.round(durationMs / steps));
  let lastDragOverEl = sourceEl;

  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const ix = sx + (tx - sx) * t;
    const iy = sy + (ty - sy) * t;
    hud.moveCursorTo(ix, iy, `DRAG → (${Math.round(ix)}, ${Math.round(iy)})`, true);

    const overEl = document.elementFromPoint(ix, iy) || document.documentElement;
    overEl.dispatchEvent(new PointerEvent("pointermove", makePointerEventInit(ix, iy, { button: 0, buttons: 1 })));
    overEl.dispatchEvent(new MouseEvent("mousemove", makeMouseEventInit(ix, iy, { button: 0, buttons: 1 })));

    if (dataTransfer) {
      if (overEl !== lastDragOverEl) {
        lastDragOverEl?.dispatchEvent(
          new DragEvent("dragleave", { bubbles: true, clientX: ix, clientY: iy, dataTransfer })
        );
        overEl.dispatchEvent(
          new DragEvent("dragenter", { bubbles: true, cancelable: true, clientX: ix, clientY: iy, dataTransfer })
        );
        lastDragOverEl = overEl;
      }
      overEl.dispatchEvent(
        new DragEvent("dragover", { bubbles: true, cancelable: true, clientX: ix, clientY: iy, dataTransfer })
      );
    }

    await sleep(stepDelay);
  }

  const dropEl = document.elementFromPoint(tx, ty) || targetEl || document.documentElement;
  if (dropEl && dropEl !== document.body && dropEl !== document.documentElement) {
    hud.highlightElement(dropEl, `DROP · ${snapshot.getElementLabel(dropEl)}`);
  }
  hud.moveCursorTo(tx, ty, `DROP · ${snapshot.getElementLabel(dropEl)}`, false);

  if (dataTransfer) {
    dropEl.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, clientX: tx, clientY: ty, dataTransfer })
    );
    sourceEl.dispatchEvent(new DragEvent("dragend", { bubbles: true, clientX: tx, clientY: ty, dataTransfer }));
  }

  dropEl.dispatchEvent(new PointerEvent("pointerup", makePointerEventInit(tx, ty, { button: 0, buttons: 0 })));
  dropEl.dispatchEvent(new MouseEvent("mouseup", makeMouseEventInit(tx, ty, { button: 0, buttons: 0 })));

  return {
    dragged: true,
    from: { x: Math.round(sx * 100) / 100, y: Math.round(sy * 100) / 100, label: snapshot.getElementLabel(sourceEl) },
    to: { x: Math.round(tx * 100) / 100, y: Math.round(ty * 100) / 100, label: snapshot.getElementLabel(dropEl) },
    steps,
  };
}

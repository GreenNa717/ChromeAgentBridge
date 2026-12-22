/**
 * 安全护栏规则、共享主题 Token、Firefox 清单与版本校验回归测试（精简核心套 2/2）
 */

import test from "node:test";
import assert from "node:assert/strict";
import { APP_META } from "../shared/constants.js";
import { matchSensitiveEvalCode, matchSensitiveText } from "../shared/guard-rules.js";
import { compareSemver, isLoopbackUrl } from "../shared/semver.js";
import { listThemePresets, resolveAppearanceTokens } from "../shared/themes.js";
import { createFirefoxManifest } from "../scripts/firefox-manifest.mjs";

test("高风险文本与脚本求值安全护栏精准匹配且不误伤常规词汇", () => {
  assert.equal(matchSensitiveText("点击立即支付按钮"), "立即支付");
  assert.equal(matchSensitiveText("Please confirm payment now"), "confirm payment");
  assert.equal(matchSensitiveText("display playback status"), null);

  assert.equal(matchSensitiveEvalCode("return document.cookie"), "document.cookie");
  assert.equal(matchSensitiveEvalCode("form.requestSubmit()"), "programmatic_form_submit");
  assert.equal(matchSensitiveEvalCode("document.title"), null);
});

test("共享主题注册表支持 4 套预设并安全规范化自定义外观参数", () => {
  assert.equal(listThemePresets().length, 4);
  const tokens = resolveAppearanceTokens({
    themeId: "warm",
    accent: "#15803D",
    fontScale: 1.5,
    density: "spacious",
    radius: 20,
    hudDock: "right",
  });
  assert.equal(tokens.themeId, "warm");
  assert.equal(tokens.accent, "#15803d");
  assert.equal(tokens.fontScale, 1.25);
  assert.equal(tokens.density, "spacious");
  assert.equal(tokens.radius, 14);
  assert.equal(tokens.hudDock, "right");
});

test("Firefox 清单适配正确移除不支持权限并注入 Gecko ID 与回环 CSP", () => {
  const ff = createFirefoxManifest({
    manifest_version: 3,
    name: APP_META.productName,
    version: APP_META.version,
    key: "dummy-key",
    permissions: ["tabs", "debugger", "tabGroups", "nativeMessaging"],
  });
  assert.equal(ff.key, undefined);
  assert.deepEqual(ff.permissions, ["tabs", "nativeMessaging"]);
  assert.equal(ff.browser_specific_settings.gecko.id, APP_META.firefoxExtensionId);
  assert.ok(ff.content_security_policy.extension_pages.includes("ws://127.0.0.1:*"));
});

test("Semver 比对与本机回环 URL 校验准确无误", () => {
  assert.equal(compareSemver("2.0.0", "1.4.1"), 1);
  assert.equal(compareSemver("2.0.0", "v2.0.0"), 0);
  assert.equal(compareSemver("1.9.9", "2.0.0"), -1);

  assert.equal(isLoopbackUrl("ws://127.0.0.1:18923"), true);
  assert.equal(isLoopbackUrl("http://localhost:18923/health"), true);
  assert.equal(isLoopbackUrl("ws://192.168.1.10:18923"), false);
});

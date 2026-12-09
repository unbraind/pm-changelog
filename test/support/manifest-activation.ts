import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { activateExtensionForTest } from "@unbrained/pm-cli/sdk/testing";
import type { ExtensionCapability } from "@unbrained/pm-cli/sdk";
import extension from "../../src/extension.ts";

/** Match the capabilities the installed package actually grants to the real host. */
function manifestCapabilities(): readonly ExtensionCapability[] {
  const manifest: unknown = JSON.parse(readFileSync(new URL("../../manifest.json", import.meta.url), "utf-8"));
  assert.ok(manifest !== null && typeof manifest === "object", "manifest.json must parse to an object");
  const { capabilities } = manifest as { capabilities?: unknown };
  assert.ok(Array.isArray(capabilities) && capabilities.every((entry) => typeof entry === "string"),
    "manifest.json must declare capabilities as an array of strings");
  return capabilities as readonly ExtensionCapability[];
}

let activation: ReturnType<typeof activateExtensionForTest> | undefined;

/** Activate once per test process under the exact declared grant. */
export function activateChangelog(): ReturnType<typeof activateExtensionForTest> {
  activation ??= (async () => {
    const result = await activateExtensionForTest(extension, { name: "pm-changelog", capabilities: manifestCapabilities() });
    assert.deepEqual(result.failed, [], "extension activation must not fail");
    return result;
  })();
  return activation;
}

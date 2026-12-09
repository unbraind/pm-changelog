import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Install the compiled extension in an owned fixture, with its real dependencies. */
export function installBuiltExtension(pmRoot: string, usePackageManifest = false): string {
  const target = join(pmRoot, "extensions/pm-changelog");
  mkdirSync(target, { recursive: true });
  cpSync(resolve("dist"), join(target, "dist"), { recursive: true });
  if (usePackageManifest) cpSync(resolve("package.json"), join(target, "package.json"));
  cpSync(resolve("manifest.json"), join(target, "manifest.json"));
  if (!usePackageManifest) writeFileSync(join(target, "package.json"), JSON.stringify({ type: "module" }));
  symlinkSync(resolve("node_modules"), join(target, "node_modules"), "junction");
  return target;
}

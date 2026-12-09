import assert from "node:assert/strict";
import { cpSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";

/** Construct a no-lifecycle npm pack invocation for a disposable proof. */
export function packProofArgs(scratch: string): string[] {
  return ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch];
}

/** Parse npm pack's JSON result, retaining the caller's single-pack assertion. */
export function proofPackFiles(result: string): { filename: string }[] {
  return JSON.parse(result) as { filename: string }[];
}

/** Read the package's existing pm host pin for its packed consumers. */
export function pinnedProofHost(repository: string): string {
  const manifest = JSON.parse(readFileSync(join(repository, "package.json"), "utf8")) as { devDependencies: Record<string, string> };
  return manifest.devDependencies["@unbrained/pm-cli"];
}

/** Copy a packed install into the fixture's extension directory. */
export function copyInstalledProofExtension(cwd: string, root: string): void {
  const extension = join(root, "extensions/pm-changelog");
  cpSync(join(cwd, "node_modules/pm-changelog"), extension, { recursive: true });
  symlinkSync(join(cwd, "node_modules"), join(extension, "node_modules"), "junction");
}

/** Install only the owned package and the pinned pm host into the scratch consumer. */
export function packedInstallArgs(installer: string, archive: string, pinned: string): string[] {
  return [installer === "npm" ? "install" : "add", "--ignore-scripts", archive, `@unbrained/pm-cli@${pinned}`];
}

/** Build and select the only archive created for a single-artifact proof. */
export function buildProofArchive(
  run: (binary: string, args: string[], cwd: string) => string, repository: string, scratch: string,
): string {
  run("npm", ["run", "build"], repository);
  const packed = proofPackFiles(run("npm", packProofArgs(scratch), repository));
  assert.equal(packed.length, 1);
  return join(scratch, packed[0]!.filename);
}

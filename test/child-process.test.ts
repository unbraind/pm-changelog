import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript5";
import { fixtureEnvironment } from "./git-fixture.ts";
import { childEnvironment } from "./support/child-environment.ts";

const subprocessFunctions = new Set(["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]);
const subprocessModules = new Set(["node:child_process", "child_process"]);

/** Recognize literal module access through require() or dynamic import. */
function loadsChildProcess(node: ts.Node): boolean {
  if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) return loadsChildProcess(node.expression);
  if (!ts.isCallExpression(node)) return false;
  const [specifier] = node.arguments;
  return !!specifier && ts.isStringLiteral(specifier) && subprocessModules.has(specifier.text)
    && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"));
}

/** Find explicit environments supplied to subprocess APIs and the PM reader in a test file. */
function subprocessEnvironments(source: ts.SourceFile): ts.ObjectLiteralElementLike[] {
  const functions = new Set(["readPmItems"]);
  const namespaces = new Set<string>();
  const declaredOptions = new Map<string, ts.ObjectLiteralExpression>();
  const environments: ts.ObjectLiteralElementLike[] = [];
  /** Resolve subprocess bindings and reusable literal options. */
  function collect(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && subprocessModules.has(node.moduleSpecifier.text)) {
      const imports = node.importClause?.namedBindings;
      if (imports && ts.isNamedImports(imports)) {
        for (const binding of imports.elements) {
          if (subprocessFunctions.has((binding.propertyName ?? binding.name).text)) functions.add(binding.name.text);
        }
      } else if (imports) {
        namespaces.add(imports.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name) && ts.isObjectLiteralExpression(node.initializer)) {
        declaredOptions.set(node.name.text, node.initializer);
      }
      if (loadsChildProcess(node.initializer)) {
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name)) {
          for (const binding of node.name.elements) {
            if (ts.isIdentifier(binding.name) && subprocessFunctions.has((binding.propertyName ?? binding.name).getText(source))) {
              functions.add(binding.name.text);
            }
          }
        }
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  /** Find the env property in inline options and in options declared above the call. */
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const target = node.expression;
      const directCall = ts.isIdentifier(target) && functions.has(target.text);
      const moduleCall = ts.isPropertyAccessExpression(target) && subprocessFunctions.has(target.name.text)
        && ((ts.isIdentifier(target.expression) && namespaces.has(target.expression.text)) || loadsChildProcess(target.expression));
      if (directCall || moduleCall) for (const arg of node.arguments) {
        const options = ts.isIdentifier(arg) ? declaredOptions.get(arg.text) : arg;
        if (!options || !ts.isObjectLiteralExpression(options)) continue;
        for (const property of options.properties) {
          if (property.name?.getText(source) === "env") environments.push(property);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return environments;
}

test("explicit test subprocess environments use the shared telemetry opt-outs", () => {
  const missingOptOuts: string[] = [];
  let checked = 0;
  for (const path of globSync("test/**/*.{ts,js,mjs,cjs}")) {
    const file = path.replaceAll("\\", "/");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const env of subprocessEnvironments(source)) {
      checked++;
      const value = (ts.isPropertyAssignment(env) ? env.initializer : env.name)?.getText(source);
      if (value?.startsWith("childEnvironment(") || value === "fixtureEnvironment()") continue;
      // The Git fixture reuses a single prepared environment in both commands.
      if (file === "test/git-fixture.ts" && value === "env") continue;
      // The copied packed probe forwards the environment from its launcher.
      if (file === "test/fixtures/contract-projection-consumer.ts" && value === "process.env") continue;
      const { line } = source.getLineAndCharacterOfPosition(env.getStart(source));
      missingOptOuts.push(`${file}:${line + 1}`);
    }
  }
  assert.ok(checked > 0);
  assert.deepEqual(missingOptOuts, []);
});

test("the structural check recognizes static and dynamic subprocess bindings", () => {
  const forms = [
    'import * as child from "node:child_process"; child.spawnSync("fixture", { env });',
    'const { spawnSync: run } = require("node:child_process"); run("fixture", { env });',
    'const child = await import("node:child_process"); child.spawnSync("fixture", { env });',
    '(await import("node:child_process")).spawnSync("fixture", { env });',
  ];
  for (const form of forms) {
    const source = ts.createSourceFile("fixture.ts", form, ts.ScriptTarget.Latest, true);
    assert.equal(subprocessEnvironments(source).length, 1, form);
  }
});

test("shared test environments override enabled telemetry and keep the caller's allowlist", () => {
  const env = {
    PM_TELEMETRY_DISABLED: "0",
    pm_telemetry_disabled: "0",
    PM_SENTRY_DISABLED: "0",
    pm_sentry_disabled: "0",
    FIXTURE_MARKER: "preserved",
  };
  const expected = { PM_TELEMETRY_DISABLED: "1", PM_SENTRY_DISABLED: "1", FIXTURE_MARKER: "preserved" };
  assert.deepEqual(childEnvironment(env), expected);
  const script = 'console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:PM_TELEMETRY_DISABLED|PM_SENTRY_DISABLED|FIXTURE_MARKER)$/i.test(key)))))';
  const child = spawnSync(process.execPath, ["-e", script], { env: childEnvironment(env), encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.equal(env.PM_TELEMETRY_DISABLED, "0");
  assert.equal(env.PM_SENTRY_DISABLED, "0");
  const gitEnv = fixtureEnvironment();
  assert.equal(gitEnv.PM_TELEMETRY_DISABLED, "1");
  assert.equal(gitEnv.PM_SENTRY_DISABLED, "1");
});

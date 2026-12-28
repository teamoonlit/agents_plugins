import assert from "node:assert/strict"
import test from "node:test"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (relative) => readFileSync(path.join(root, relative), "utf8")

function parseToml(text) {
  const out = {}
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/)
    if (match) out[match[1]] = match[2]
  }
  return out
}

test("package metadata matches the OpenCode 2.6.7 GUI manifest", () => {
  const pkg = JSON.parse(read("package.json"))
  const manifest = parseToml(read("gui/plugin.toml"))

  assert.equal(pkg.name, "opencode-usage-dashboard")
  assert.equal(pkg.version, "0.1.0")
  assert.equal(pkg.license, "MIT")
  assert.equal(pkg.type, "module")
  assert.equal(pkg.exports["./gui-experimental"], "./gui/plugin.toml")
  assert.deepEqual(pkg.repository.directory, "packages/opencode-usage-dashboard")
  assert.ok(pkg.dependencies["@opencode/plugin"].includes("2.6.7"))
  assert.ok(pkg.files.includes("gui"))
  assert.ok(pkg.files.includes("docs"))
  assert.ok(pkg.files.includes("README.md"))
  assert.ok(pkg.files.includes("LICENSE"))

  assert.equal(manifest.id, "usage-dashboard")
  assert.equal(manifest.name, "Usage Dashboard")
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.contract, "1.23")
  assert.equal(manifest.entry, "init.ts")
  assert.match(manifest.id, /^[a-z][a-z0-9-]{0,63}$/)
  assert.ok(existsSync(path.join(root, "gui", manifest.entry)))
  assert.match(read("gui/plugin.toml"), /^#:schema \.\.\/node_modules\/@opencode\/plugin\/gui-experimental\/plugin\.schema\.json$/m)
  assert.match(read("LICENSE"), /^MIT License/)
})

test("required standalone files exist and do not reference the original workspace", () => {
  for (const file of [
    "README.md",
    "LICENSE",
    "docs/METRICS.md",
    "gui/plugin.toml",
    "gui/init.ts",
    "gui/dashboard.ts",
    "gui/state.ts",
    "gui/charts.ts",
    "gui/components.ts",
    "gui/data.ts",
    "gui/metrics.ts",
    "gui/format.ts",
    "gui/tsconfig.json",
  ]) {
    assert.ok(existsSync(path.join(root, file)), `missing ${file}`)
  }

  const sources = [
    "package.json",
    "README.md",
    "docs/METRICS.md",
    ...readdirSync(path.join(root, "gui"))
      .filter((name) => name.endsWith(".ts") || name === "plugin.toml")
      .map((name) => `gui/${name}`),
  ]
  for (const file of sources) {
    const text = read(file)
    assert.doesNotMatch(text, /agent_dashboard|D:\/03_Workspace|lib\/metrics\.mjs|C:\\Users\\/, `${file} still references the original workspace`)
  }
})

test("relative imports inside gui resolve and tsconfig targets the 2.6.7 plugin types", () => {
  const guiDir = path.join(root, "gui")
  for (const name of readdirSync(guiDir).filter((entry) => entry.endsWith(".ts"))) {
    const text = readFileSync(path.join(guiDir, name), "utf8")
    for (const match of text.matchAll(/(?:from|import)\s*["'](\.[^"']+)["']/g)) {
      const target = path.resolve(guiDir, match[1])
      assert.ok(existsSync(target), `${name} imports missing ${match[1]}`)
    }
    for (const match of text.matchAll(/from\s+["']([^."'][^"']*)["']/g)) {
      assert.ok(["@opencode/plugin", "@opencode/ui"].includes(match[1]), `${name} imports unexpected package ${match[1]}`)
    }
  }
  const tsconfig = JSON.parse(read("gui/tsconfig.json"))
  assert.equal(tsconfig.extends, "@opencode/plugin/gui-experimental/tsconfig.json")
  assert.equal(tsconfig.compilerOptions.allowImportingTsExtensions, true)
})

test("README and metrics documentation describe installation, testing, and current formulas", () => {
  const readme = read("README.md")
  assert.ok(readme.includes('opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-usage-dashboard"'))
  assert.ok(readme.includes("2.6.7"))
  assert.ok(readme.includes("docs/METRICS.md"))
  assert.ok(readme.includes("pnpm --filter opencode-usage-dashboard test"))
  assert.ok(readme.includes("pnpm --filter opencode-usage-dashboard typecheck"))

  const metrics = read("docs/METRICS.md")
  assert.ok(metrics.includes("time.firstToken"))
  assert.ok(metrics.includes("MIN_REASON_TOKENS"))
  assert.ok(metrics.includes("gui/metrics.ts"))
  assert.ok(metrics.includes("2.6.7"))
  assert.ok(metrics.includes("1.23"))
})

test("the manifest and package stay aligned with the repository workspace conventions", () => {
  const pkg = JSON.parse(read("package.json"))
  const manifest = parseToml(read("gui/plugin.toml"))
  assert.equal(pkg.scripts.test, "node --test test/*.test.mjs")
  assert.equal(pkg.scripts.typecheck, "tsc --noEmit -p gui/tsconfig.json")
  assert.equal(manifest.entry, "init.ts")
  // The dashboard plugin id remains stable so commands and saved hot state keep working.
  assert.equal(manifest.id, "usage-dashboard")
})

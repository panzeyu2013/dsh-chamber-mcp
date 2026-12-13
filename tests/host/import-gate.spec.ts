import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import ts from 'typescript'

interface Manifest {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const root = process.cwd()
const readJson = <T>(relative: string): T => JSON.parse(readFileSync(join(root, relative), 'utf8')) as T
const pkg = readJson<Manifest>('package.json')
const lock = readJson<{ packages: Record<string, { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; resolved?: string; integrity?: string; version?: string }> }>('package-lock.json')

function runtimeSpecifiers(sourceText: string, fileName: string): string[] {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: string[] = []
  const constStrings = new Map<string, string>()
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && ts.isStringLiteral(node.initializer)) {
      constStrings.set(node.name.text, node.initializer.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(source)
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly !== true) found.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) found.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0]
      if (first !== undefined && ts.isStringLiteral(first)) found.push(first.text)
      else if (first !== undefined && ts.isIdentifier(first)) found.push(constStrings.get(first.text) ?? ('<dynamic:' + first.text + '>'))
      else found.push('<dynamic>')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/')
  return specifier.split('/')[0] ?? specifier
}

function allowedRuntimeSpecifier(specifier: string, manifest: Manifest): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return true
  if (specifier.startsWith('node:')) return true
  if (builtinModules.includes(specifier)) return true
  const name = packageNameOf(specifier)
  return Object.hasOwn(manifest.dependencies ?? {}, name) || Object.hasOwn(manifest.peerDependencies ?? {}, name)
}

function runtimeViolations(sources: Record<string, string>, manifest: Manifest): string[] {
  const violations: string[] = []
  for (const [file, text] of Object.entries(sources)) {
    for (const specifier of runtimeSpecifiers(text, file)) {
      if (!allowedRuntimeSpecifier(specifier, manifest)) violations.push(file + ': ' + specifier)
    }
  }
  return violations
}

function hostSources(): Record<string, string> {
  const files: Record<string, string> = {}
  for (const entry of readdirSync(join(root, 'src'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      files['src/' + entry.name] = readFileSync(join(root, 'src', entry.name), 'utf8')
    }
  }
  for (const entry of readdirSync(join(root, 'src', 'shared'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.ts')) {
      files['src/shared/' + entry.name] = readFileSync(join(root, 'src', 'shared', entry.name), 'utf8')
    }
  }
  return files
}

describe('host runtime dependency gate', () => {
  it('keeps smol-toml as a production dependency with a synced lockfile surface and installed entry', () => {
    expect(pkg.dependencies?.['smol-toml']).toBeDefined()
    expect(pkg.devDependencies?.['smol-toml']).toBeUndefined()
    expect(lock.packages['']?.dependencies).toEqual(pkg.dependencies)
    expect(lock.packages['']?.devDependencies?.['smol-toml']).toBeUndefined()
    const installed = lock.packages['node_modules/smol-toml']
    expect(installed?.version).toBe(pkg.dependencies?.['smol-toml'])
    expect(installed?.resolved).toBeTruthy()
    expect(installed?.integrity).toBeTruthy()
  })

  it('allows only dependencies or peerDependencies for host runtime value imports', () => {
    expect(runtimeViolations(hostSources(), pkg)).toEqual([])
    const importHost = readFileSync(join(root, 'src', 'import-host.ts'), 'utf8')
    expect(runtimeSpecifiers(importHost, 'src/import-host.ts')).toContain('smol-toml')
    expect(runtimeSpecifiers(importHost, 'src/import-host.ts')).toContain('node:crypto')
    const upstream = readFileSync(join(root, 'src', 'upstream.ts'), 'utf8')
    expect(runtimeSpecifiers(upstream, 'src/upstream.ts')).toContain('@deepseek-ai/dsh-mcp-client')
  })

  it('ignores type-only imports/reexports and flags missing value and dynamic imports', () => {
    const fixture = {
      'ok.ts': [
        "import { Context } from '@deepseek-ai/cordis'",
        "import { parse } from 'smol-toml'",
        "import type { Missing } from 'missing-package'",
        "export type { MissingAgain } from 'missing-package'",
      ].join(String.fromCharCode(10)),
      'bad.ts': [
        "import { nope } from 'not-in-manifest'",
        "const lazy = () => import('dynamic-not-in-manifest')",
      ].join(String.fromCharCode(10)),
    }
    expect(runtimeViolations(fixture, pkg)).toEqual([
      'bad.ts: not-in-manifest',
      'bad.ts: dynamic-not-in-manifest',
    ])
  })

  it('keeps shared browser-safe import-rules free of Node and third-party runtime imports', () => {
    const rules = readFileSync(join(root, 'src', 'shared', 'import-rules.ts'), 'utf8')
    const external = runtimeSpecifiers(rules, 'src/shared/import-rules.ts').filter(
      (specifier) => !specifier.startsWith('.'),
    )
    expect(external).toEqual([])
  })
})

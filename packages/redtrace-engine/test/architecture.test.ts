import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const sourceRoot = path.resolve(import.meta.dirname, '../src')
const packageRoot = path.join(sourceRoot, 'index')
const dshRoot = path.resolve(sourceRoot, '../../redtrace-dsh')
const dshSourceRoot = path.join(dshRoot, 'src')
const sharedDshSources = new Set(['roles.ts', 'task-plugins.ts', 'tool-domains.ts'].map(file => path.join(dshSourceRoot, file)))
const sourceFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const filename = path.join(directory, entry.name)
  return entry.isDirectory() ? sourceFiles(filename) : filename.endsWith('.ts') ? [filename] : []
})
const moduleReferences = (filename: string) => {
  const references: string[] = []
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node) => {
    const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
      ? node.moduleSpecifier
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0] : undefined
    if (specifier && ts.isStringLiteral(specifier)) references.push(specifier.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return references
}
const implementationModules = sourceFiles(sourceRoot).filter(filename => filename !== packageRoot + '.ts')

test('Engine implementation modules do not import the package composition root', () => {
  const violations: string[] = []
  for (const filename of implementationModules) for (const reference of moduleReferences(filename)) {
    const target = reference.startsWith('.')
      ? path.resolve(path.dirname(filename), reference).replace(/\.(?:[cm]?[jt]sx?)$/, '')
      : reference === '@redtrace/engine' ? packageRoot : undefined
    if (target === packageRoot) violations.push(path.relative(sourceRoot, filename))
  }
  assert.deepEqual(violations, [])
})

test('Engine imports only approved DSH shared source modules', () => {
  const violations: string[] = []
  for (const filename of implementationModules) for (const reference of moduleReferences(filename)) {
    const target = reference.startsWith('.')
      ? path.resolve(path.dirname(filename), reference)
      : reference === '@redtrace/dsh' ? dshRoot : undefined
    if (!target) continue
    const relative = path.relative(dshRoot, target)
    if (!relative.startsWith('..') && !path.isAbsolute(relative) && !sharedDshSources.has(target)) {
      violations.push(`${path.relative(sourceRoot, filename)} -> ${relative}`)
    }
  }
  assert.deepEqual(violations, [])
})

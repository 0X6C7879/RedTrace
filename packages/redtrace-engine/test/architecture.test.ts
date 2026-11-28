import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const sourceRoot = path.resolve(import.meta.dirname, '../src')
const packageRoot = path.join(sourceRoot, 'index')
const sourceFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const filename = path.join(directory, entry.name)
  return entry.isDirectory() ? sourceFiles(filename) : filename.endsWith('.ts') ? [filename] : []
})

test('Engine implementation modules do not import the package composition root', () => {
  const violations: string[] = []
  for (const filename of sourceFiles(sourceRoot).filter(filename => filename !== packageRoot)) {
    const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node) => {
      const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
        ? node.moduleSpecifier
        : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) ? node.arguments[0] : undefined
      if (specifier && ts.isStringLiteral(specifier)) {
        const target = specifier.text.startsWith('.')
          ? path.resolve(path.dirname(filename), specifier.text).replace(/\.(?:[cm]?[jt]sx?)$/, '')
          : specifier.text === '@redtrace/engine' ? packageRoot : undefined
        if (target === packageRoot) violations.push(path.relative(sourceRoot, filename))
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  assert.deepEqual(violations, [])
})

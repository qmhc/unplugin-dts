import { dirname, isAbsolute, relative, resolve } from 'node:path'

import MagicString from 'magic-string'
import ts from './ts-loader.cjs'
import { importResolves, isAliasGlobal, isRegExp, normalizePath } from './utils'

import type { Alias } from './types'

const globSuffixRE = /^((?:.*\.[^.]+)|(?:\*+))$/

export function normalizeGlob(path: string) {
  if (/[\\/]$/.test(path)) {
    return path + '**'
  } else if (!globSuffixRE.test(path.split(/[\\/]/).pop()!)) {
    return path + '/**'
  }

  return path
}

function walkSourceFile(
  sourceFile: ts.Node,
  callback: (node: ts.Node, parent: ts.Node) => void | boolean,
) {
  function walkNode(
    node: ts.Node,
    parent: ts.Node,
    callback: (node: ts.Node, parent: ts.Node) => void | boolean,
  ) {
    if (callback(node, parent) !== false) {
      node.forEachChild(child => walkNode(child, node, callback))
    }
  }

  sourceFile.forEachChild(child => walkNode(child, sourceFile, callback))
}

function isAliasMatch(alias: Alias, importer: string) {
  if (isRegExp(alias.find)) return alias.find.test(importer)
  if (importer.length < alias.find.length) return false
  if (importer === alias.find) return true

  return (
    importer.indexOf(alias.find) === 0 &&
    (alias.find.endsWith('/') || importer.substring(alias.find.length)[0] === '/')
  )
}

function transformAlias(
  importer: string,
  dir: string,
  aliases: Alias[],
  aliasesExclude: (string | RegExp)[],
) {
  if (
    aliases?.length &&
    !aliasesExclude.some(e => (isRegExp(e) ? e.test(importer) : String(e) === importer))
  ) {
    for (const alias of aliases) {
      if (!isAliasMatch(alias, importer)) continue

      const replacement = isAbsolute(alias.replacement)
        ? normalizePath(relative(dir, alias.replacement))
        : normalizePath(alias.replacement)

      const endsWithSlash =
        typeof alias.find === 'string'
          ? alias.find.endsWith('/')
          : importer.match(alias.find)![0].endsWith('/')
      const truthPath = importer.replace(alias.find, replacement + (endsWithSlash ? '/' : ''))

      const absolutePath = resolve(dir, truthPath)
      const normalizedPath = normalizePath(relative(dir, absolutePath))
      const resultPath = normalizedPath.startsWith('.') ? normalizedPath : `./${normalizedPath}`

      if (!isAliasGlobal(alias)) return resultPath
      if (importResolves(absolutePath)) return resultPath
      // global alias didn't resolve — continue to try next alias
    }
  }

  return importer
}

const vlsRE = /^_?__VLS_/

function isVLSNode(node: ts.Node) {
  if (ts.isVariableStatement(node)) {
    return node.declarationList.declarations.some(
      d => ts.isIdentifier(d.name) && vlsRE.test(`${d.name.escapedText}`),
    )
  }

  if (ts.isTypeAliasDeclaration(node)) {
    return vlsRE.test(`${node.name.escapedText}`)
  }

  if (ts.isFunctionDeclaration(node)) {
    return !!node.name && vlsRE.test(`${node.name.escapedText}`)
  }

  return false
}

export function transformCode(options: {
  filePath: string,
  content: string,
  aliases: Alias[],
  aliasesExclude: (string | RegExp)[],
  staticImport: boolean,
  clearPureImport: boolean,
  cleanVueFileName: boolean,
  replaceUnresolvedVLS?: boolean,
  resolveModuleSpecifier?: (specifier: ts.StringLiteral) => string | undefined,
  transformModuleSpecifier?: (specifier: string) => string,
}) {
  const s = new MagicString(options.content)
  const ast = ts.createSourceFile('a.ts', options.content, ts.ScriptTarget.Latest, true)

  const dir = dirname(options.filePath)

  const importMap = new Map<string, Set<string>>()
  const usedDefault = new Map<string, string>()
  const declareModules: string[] = []

  const toLibName = (specifier: ts.StringLiteral) => {
    const origin = specifier.text
    let name = transformAlias(origin, dir, options.aliases, options.aliasesExclude)

    // 显式别名优先；排除规则同时约束自动解析的 paths 和 imports。
    if (
      name === origin &&
      !options.aliasesExclude.some(e => (isRegExp(e) ? e.test(origin) : e === origin))
    ) {
      name = options.resolveModuleSpecifier?.(specifier) ?? name
    }

    if (options.cleanVueFileName) {
      name = name.replace(/\.vue$/, '')
    }

    return options.transformModuleSpecifier?.(name) ?? name
  }

  let indexCount = 0
  let importCount = 0

  // Collect locally declared __VLS_ identifiers (type aliases, interfaces, functions, variables)
  // so we only replace unresolved __VLS_ type references, not those with local declarations.
  const declaredVLS = new Set<string>()
  const shouldReplaceVLS = options.replaceUnresolvedVLS ?? false

  if (shouldReplaceVLS) {
    walkSourceFile(ast, node => {
      if (
        ts.isTypeAliasDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        vlsRE.test(`${node.name.escapedText}`)
      ) {
        declaredVLS.add(`${node.name.escapedText}`)
      }

      if (ts.isInterfaceDeclaration(node) && vlsRE.test(`${node.name.escapedText}`)) {
        declaredVLS.add(`${node.name.escapedText}`)
      }

      if (ts.isFunctionDeclaration(node) && node.name && vlsRE.test(`${node.name.escapedText}`)) {
        declaredVLS.add(`${node.name.escapedText}`)
      }

      if (ts.isVariableStatement(node)) {
        node.declarationList.declarations.forEach(d => {
          if (ts.isIdentifier(d.name) && vlsRE.test(`${d.name.escapedText}`)) {
            declaredVLS.add(`${d.name.escapedText}`)
          }
        })
      }
    })
  }

  walkSourceFile(ast, (node, parent) => {
    if (ts.isImportDeclaration(node)) {
      if (!node.importClause) {
        if (options.clearPureImport) {
          s.remove(node.pos, node.end)
        } else if (ts.isStringLiteral(node.moduleSpecifier)) {
          const libName = toLibName(node.moduleSpecifier)
          if (libName !== node.moduleSpecifier.text) {
            s.update(node.moduleSpecifier.pos, node.moduleSpecifier.end, ` '${libName}'`)
          }
        }
        ++importCount
      } else if (
        ts.isStringLiteral(node.moduleSpecifier) &&
        (node.importClause.name ||
          (node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)))
      ) {
        const libName = toLibName(node.moduleSpecifier)
        const importSet =
          importMap.get(libName) ?? importMap.set(libName, new Set<string>()).get(libName)!

        if (node.importClause.name && !usedDefault.has(libName)) {
          const usedType = node.importClause.name.escapedText as string

          usedDefault.set(libName, usedType)
          importSet.add(`default as ${usedType}`)
        }

        if (node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          node.importClause.namedBindings.elements.forEach(element => {
            if (element.propertyName) {
              importSet.add(`${element.propertyName.getText(ast)} as ${element.name.escapedText}`)
            } else {
              importSet.add(element.name.escapedText as string)
            }
          })
        }

        s.remove(node.pos, node.end)
        ++importCount
      } else if (
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.importClause.namedBindings &&
        ts.isNamespaceImport(node.importClause.namedBindings)
      ) {
        const libName = toLibName(node.moduleSpecifier)

        if (libName !== node.moduleSpecifier.text) {
          s.update(node.moduleSpecifier.pos, node.moduleSpecifier.end, ` '${libName}'`)
        }

        ++importCount
      }

      return false
    }

    if (
      shouldReplaceVLS &&
      ts.isTypeReferenceNode(node) &&
      ts.isIdentifier(node.typeName) &&
      vlsRE.test(`${node.typeName.escapedText}`) &&
      !declaredVLS.has(`${node.typeName.escapedText}`)
    ) {
      s.update(node.getStart(ast), node.end, '{}')
      return false
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      const libName = toLibName(node.argument.literal)

      if (!options.staticImport || !node.qualifier || !ts.isIdentifier(node.qualifier)) {
        s.update(node.argument.literal.pos, node.argument.literal.end, `'${libName}'`)

        return !!node.typeArguments
      }

      const importSet =
        importMap.get(libName) ?? importMap.set(libName, new Set<string>()).get(libName)!

      let usedType = node.qualifier.escapedText as string

      if (usedType === 'default') {
        usedType =
          usedDefault.get(libName) ??
          usedDefault.set(libName, `__DTS_DEFAULT_${indexCount++}__`).get(libName)!

        importSet.add(`default as ${usedType}`)
        s.update(node.qualifier.pos, node.qualifier.end, usedType)
      } else {
        importSet.add(usedType)
      }

      // s.update(node.pos, node.end, ` ${usedType}`)
      if (node.isTypeOf) {
        s.update(node.getStart(ast), node.argument.end + 2, 'typeof ')
      } else if (
        ts.isImportTypeNode(parent) &&
        parent.typeArguments &&
        parent.typeArguments[0] === node
      ) {
        s.remove(node.pos, node.argument.end + 2)
      } else {
        s.update(node.pos, node.argument.end + 2, ' ')
      }

      return !!node.typeArguments
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      const specifier = node.moduleReference.expression
      const libName = toLibName(specifier)

      if (libName !== specifier.text) {
        s.update(specifier.pos, specifier.end, `'${libName}'`)
      }

      return false
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      s.update(node.arguments[0].pos, node.arguments[0].end, `'${toLibName(node.arguments[0])}'`)

      return false
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      s.update(
        node.moduleSpecifier.pos,
        node.moduleSpecifier.end,
        ` '${toLibName(node.moduleSpecifier)}'`,
      )

      return false
    }

    if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      if (
        ts.isIdentifier(node.name) &&
        node.name.escapedText === 'global' &&
        node.body.statements.some(isVLSNode)
      ) {
        s.remove(node.pos, node.end)
      } else {
        let libName = ''
        if (ts.isStringLiteral(node.name)) {
          libName = toLibName(node.name)

          if (libName !== node.name.text) {
            s.update(node.name.pos, node.name.end, ` '${libName}'`)
          }
        }

        // Imports in the block have to stay in it, so only rewrite their specifiers in place
        walkModuleSpecifiers(node.body, specifier => {
          const name = toLibName(specifier)

          if (name !== specifier.text) {
            s.update(specifier.getStart(ast), specifier.end, `'${name}'`)
          }
        })

        if (
          (!libName || !libName.startsWith('.')) &&
          node.modifiers?.[0] &&
          node.modifiers[0].kind === ts.SyntaxKind.DeclareKeyword &&
          !node.body.statements.some(
            s => ts.isExportAssignment(s) || ts.isExportDeclaration(s) || ts.isImportDeclaration(s),
          )
        ) {
          declareModules.push(s.slice(node.pos, node.end + 1))
        }
      }

      return false
    }
  })

  let prependImports = ''

  importMap.forEach((importSet, libName) => {
    prependImports += `import { ${Array.from(importSet).join(', ')} } from '${libName}';\n`
  })

  s.trimStart('\n').prepend(prependImports)

  return {
    content: s.toString(),
    declareModules,
    diffLineCount:
      importMap.size && importCount < importMap.size ? importMap.size - importCount : null,
  }
}

/**
 * Calls back with every module specifier in a node.
 */
function walkModuleSpecifiers(root: ts.Node, callback: (specifier: ts.StringLiteral) => void) {
  walkSourceFile(root, node => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      callback(node.moduleSpecifier)
      return false
    }

    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      callback(node.argument.literal)
      // Type arguments can contain other imports
      return !!node.typeArguments
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      callback(node.moduleReference.expression)
      return false
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      callback(node.arguments[0])
      return false
    }

    if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
      callback(node.name)
    }
  })
}

/**
 * 仅改写声明内的模块引用，不改变其余声明结构。
 */
export function transformModuleSpecifiers(
  content: string,
  transform: (specifier: string) => string,
) {
  const s = new MagicString(content)
  const ast = ts.createSourceFile('declaration.d.ts', content, ts.ScriptTarget.Latest)

  const update = (specifier: ts.StringLiteral) => {
    const transformed = transform(specifier.text)
    if (transformed !== specifier.text) {
      s.update(specifier.getStart(ast), specifier.end, `'${transformed}'`)
    }
  }

  walkModuleSpecifiers(ast, update)

  return s.toString()
}

/**
 * 收集声明文件中仍依赖其他本地文件的相对模块引用。
 */
export function collectRelativeModuleSpecifiers(content: string) {
  const ast = ts.createSourceFile('bundle.d.ts', content, ts.ScriptTarget.Latest)
  const specifiers = new Set<string>()

  walkSourceFile(ast, node => {
    let specifier: ts.StringLiteral | undefined

    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifier = node.moduleSpecifier
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifier = node.argument.literal
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifier = node.moduleReference.expression
    }

    if (specifier && /^\.\.?\//.test(specifier.text)) {
      specifiers.add(specifier.text)
    }
  })

  return [...specifiers]
}

export function hasNormalExport(content: string) {
  const ast = ts.createSourceFile('a.ts', content, ts.ScriptTarget.Latest)

  let has = false

  walkSourceFile(ast, node => {
    if (ts.isExportDeclaration(node)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          if (element.name.getText(ast) !== 'default') {
            has = true
            break
          }
        }
      } else {
        has = true
      }
    } else if ('modifiers' in node && Array.isArray(node.modifiers) && node.modifiers.length > 1) {
      for (let i = 0, len = node.modifiers.length; i < len; ++i) {
        if (
          node.modifiers[i].kind === ts.SyntaxKind.ExportKeyword &&
          node.modifiers[i + 1]?.kind !== ts.SyntaxKind.DefaultKeyword
        ) {
          has = true
          break
        }
      }
    }

    return false
  })

  return has
}

export function hasExportDefault(content: string) {
  const ast = ts.createSourceFile('a.ts', content, ts.ScriptTarget.Latest)

  let has = false

  walkSourceFile(ast, node => {
    if (ts.isExportAssignment(node)) {
      has = true
    } else if (
      ts.isExportDeclaration(node) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const element of node.exportClause.elements) {
        if (element.name.getText(ast) === 'default') {
          has = true
          break
        }
      }
    } else if ('modifiers' in node && Array.isArray(node.modifiers) && node.modifiers.length > 1) {
      for (let i = 0, len = node.modifiers.length; i < len; ++i) {
        if (
          node.modifiers[i].kind === ts.SyntaxKind.ExportKeyword &&
          node.modifiers[i + 1]?.kind === ts.SyntaxKind.DefaultKeyword
        ) {
          has = true
          break
        }
      }
    }

    return false
  })

  return has
}

/**
 * Rewriting of `import`s and re-`export`s that a `blob:` module cannot resolve.
 *
 * A module is evaluated from a `blob:` URL, which cannot be the base of a
 * relative specifier, and there is no import map for bare specifiers. So the
 * dependencies are loaded by `require.import` beforehand, and the module reads
 * them from an {@link ImportScope}.
 */
import { type AnyNode, type Options, type Pattern, parse } from "acorn";
import { simple } from "acorn-walk";

const OPTIONS: Options = {
  allowHashBang: true,
  ecmaVersion: "latest",
  sourceType: "module",
};

/**
 * Key on a `require` of the map from scope IDs to {@link ImportScope}s.
 */
export const IMPORT_SCOPES = "obsidian-modules:import-scopes";

/**
 * What a rewritten module uses to access its dependencies.
 */
export interface ImportScope {
  /** Default exports of the static dependencies. */
  readonly defaults: readonly unknown[];
  /** Namespaces of the static dependencies. */
  readonly namespaces: readonly object[];
  /** Replacement of the dynamic `import()`. */
  readonly dynamic: (specifier: unknown) => Promise<unknown>;
}

export interface RewrittenImports {
  /** Code without the rewritten statements. Line numbers are kept. */
  readonly code: string;
  /** Single-line declarations of what the rewritten statements declare. */
  readonly declarations: string;
  /** Names explicitly exported by the module. */
  readonly exported: readonly string[];
  /** Whether the code needs an {@link ImportScope}. */
  readonly rewritten: boolean;
  /** Identifier of the {@link ImportScope} in the code. */
  readonly scope: string;
  /** Static dependencies in evaluation order. */
  readonly specifiers: readonly string[];
  /** Indices of the dependencies that are `export *`-ed. */
  readonly stars: readonly number[];
}

/**
 * Whether a specifier is an absolute URL, which the engine resolves itself.
 *
 * @param specifier module specifier
 * @returns whether it is an absolute URL
 */
export function isURLSpecifier(specifier: string): boolean {
  try {
    new URL(specifier);
    return true;
  } catch {
    return false;
  }
}

/**
 * Rewrites the `import`s and re-`export`s of a module.
 *
 * Absolute URLs, imports with attributes, and code that cannot be parsed as a
 * module are left as is.
 *
 * @param code code of the module
 * @returns the rewritten code and its dependencies
 */
export function rewriteImports(code: string): RewrittenImports {
  let scope = "$obsidianModules";
  while (code.includes(scope)) {
    scope += "$";
  }
  const unchanged = {
    code,
    declarations: "",
    exported: [],
    rewritten: false,
    scope,
    specifiers: [],
    stars: [],
  };
  if (!/\b(?:from|import)\b/u.test(code)) {
    return unchanged;
  }
  let tree;
  try {
    tree = parse(code, OPTIONS);
  } catch (error) {
    // The engine reports the syntax error when the module is evaluated.
    /* @__PURE__ */ self.console.debug(error);
    return unchanged;
  }

  const declarations: string[] = [],
    edits: { readonly start: number; readonly end: number; text: string }[] =
      [],
    exported: string[] = [],
    specifiers: string[] = [],
    stars: number[] = [];
  let reexports = 0;

  function dependency(node: {
    readonly attributes: readonly unknown[];
    readonly end: number;
    readonly source?: { readonly value?: unknown } | null | undefined;
    readonly start: number;
  }): number | null {
    const specifier = node.source?.value;
    if (
      typeof specifier !== "string" ||
      node.attributes.length > 0 ||
      isURLSpecifier(specifier)
    ) {
      return null;
    }
    edits.push({
      end: node.end,
      start: node.start,
      // The semicolon keeps the statements around it apart.
      text: `;${code.slice(node.start + 1, node.end).replace(/[^\r\n\p{Zl}\p{Zp}]/gu, " ")}`,
    });
    const index = specifiers.indexOf(specifier);
    return index >= 0 ? index : specifiers.push(specifier) - 1;
  }

  function value(index: number, name: string): string {
    return name === "default"
      ? `${scope}.defaults[${String(index)}]`
      : `${scope}.namespaces[${String(index)}][${JSON.stringify(name)}]`;
  }

  function reexport(expression: string, name: string): void {
    const local = `${scope}_${String(reexports++)}`;
    declarations.push(
      `const ${local}=${expression}`,
      `export{${local} as ${JSON.stringify(name)}}`,
    );
  }

  for (const node of tree.body) {
    switch (node.type) {
      case "ImportDeclaration": {
        const index = dependency(node);
        if (index === null) {
          break;
        }
        for (const specifier of node.specifiers) {
          const { name } = specifier.local;
          switch (specifier.type) {
            case "ImportDefaultSpecifier":
              declarations.push(`const ${name}=${value(index, "default")}`);
              break;
            case "ImportNamespaceSpecifier":
              declarations.push(
                `const ${name}=${scope}.namespaces[${String(index)}]`,
              );
              break;
            case "ImportSpecifier":
              declarations.push(
                `const ${name}=${value(index, moduleName(specifier.imported))}`,
              );
              break;
          }
        }
        break;
      }
      case "ExportAllDeclaration": {
        if (node.exported) {
          exported.push(moduleName(node.exported));
        }
        const index = dependency(node);
        if (index === null) {
          break;
        }
        if (node.exported) {
          reexport(
            `${scope}.namespaces[${String(index)}]`,
            moduleName(node.exported),
          );
        } else {
          stars.push(index);
        }
        break;
      }
      case "ExportNamedDeclaration": {
        if (node.declaration) {
          exported.push(...declaredNames(node.declaration));
        }
        exported.push(
          ...node.specifiers.map((specifier) => moduleName(specifier.exported)),
        );
        const index = dependency(node);
        if (index === null) {
          break;
        }
        for (const specifier of node.specifiers) {
          reexport(
            value(index, moduleName(specifier.local)),
            moduleName(specifier.exported),
          );
        }
        break;
      }
      default:
        break;
    }
  }
  simple(tree, {
    ImportExpression(node) {
      const { options, source, start } = node;
      if (
        options ||
        (source.type === "Literal" &&
          typeof source.value === "string" &&
          isURLSpecifier(source.value))
      ) {
        return;
      }
      edits.push({
        end: start + "import".length,
        start,
        text: `${scope}.dynamic`,
      });
    },
  });
  if (edits.length === 0) {
    return unchanged;
  }

  let code2 = "",
    last = 0;
  for (const { end, start, text } of edits.sort(
    (left, right) => left.start - right.start,
  )) {
    code2 += `${code.slice(last, start)}${text}`;
    last = end;
  }
  return {
    code: `${code2}${code.slice(last)}`,
    declarations: declarations.map((decl) => `${decl};`).join(""),
    exported,
    rewritten: true,
    scope,
    specifiers,
    stars,
  };
}

/**
 * Generates the prefix of a rewritten module.
 *
 * @param rewritten rewritten module
 * @param scopeExpression expression evaluating to the {@link ImportScope}
 * @param namespaces namespaces of the static dependencies
 * @param reserved names that `export *` must not export
 * @returns single-line prefix
 */
export function importPrefix(
  rewritten: RewrittenImports,
  scopeExpression: string,
  namespaces: readonly object[],
  reserved: readonly string[] = [],
): string {
  const { declarations, exported, scope, stars } = rewritten,
    names = new Set(["default", ...reserved, ...exported]),
    ret = [`const ${scope}=${scopeExpression};${declarations}`];
  let count = 0;
  for (const index of stars) {
    for (const name of Object.keys(namespaces[index] ?? {})) {
      if (names.has(name)) {
        continue;
      }
      names.add(name);
      const local = `${scope}_star${String(count++)}`,
        key = JSON.stringify(name);
      ret.push(
        `const ${local}=${scope}.namespaces[${String(index)}][${key}];`,
        `export{${local} as ${key}};`,
      );
    }
  }
  return ret.join("");
}

/**
 * Converts the result of `require.import` to a namespace and a default export.
 *
 * A module without a default export, such as a CommonJS module, is its own
 * default export.
 *
 * @param value result of `require.import`
 * @returns namespace and default export
 */
export function toNamespace(value: unknown): readonly [object, unknown] {
  const namespace: object = Object(value) as object; // `Object(value)` is always an object, but is typed as `any`
  return [namespace, "default" in namespace ? namespace.default : value];
}

function moduleName(
  node:
    | { readonly type: "Identifier"; readonly name: string }
    | { readonly type: "Literal"; readonly value?: unknown },
): string {
  return node.type === "Identifier" ? node.name : String(node.value);
}

function declaredNames(node: AnyNode): string[] {
  switch (node.type) {
    case "VariableDeclaration":
      return node.declarations.flatMap(({ id }) => patternNames(id));
    case "ClassDeclaration":
    case "FunctionDeclaration":
      return node.id ? [node.id.name] : [];
    default:
      return [];
  }
}

function patternNames(node: Pattern): string[] {
  switch (node.type) {
    case "Identifier":
      return [node.name];
    case "ArrayPattern":
      return node.elements.flatMap((element) =>
        element ? patternNames(element) : [],
      );
    case "AssignmentPattern":
      return patternNames(node.left);
    case "ObjectPattern":
      return node.properties.flatMap((property) =>
        patternNames(
          property.type === "RestElement" ? property.argument : property.value,
        ),
      );
    case "RestElement":
      return patternNames(node.argument);
    default:
      return [];
  }
}

import {
  type AnyObject,
  EventEmitterLite,
  Functions,
  activeSelf,
  addCommand,
  aroundIdentityFactory,
  attachFunctionSourceMap,
  clearProperties,
  escapeJavaScriptString as escJSStr,
  launderUnchecked,
  patchWindows,
  promisePromise,
  sleep2,
} from "@polyipseity/obsidian-plugin-library";
import { parse } from "acorn";
import { isPrimitive, noop } from "es-toolkit";
import { around } from "monkey-around";
import type {
  Context,
  ImportOptions,
  ModuleCache,
  Require,
  RequireOptions,
  Resolve,
  Resolved,
} from "obsidian-modules";
import { PRECOMPILE_SYNC_PREFIX } from "../magic.js";
import type { ModulesPlugin } from "../main.js";
import { normalizeURL } from "../utils.js";
import type { attachSourceMap } from "../worker.js";
import {
  patchContextForDataview,
  patchContextForEditor,
  patchContextForPreview,
  patchContextForTemplater,
} from "./context.js";
import {
  IMPORT_SCOPES,
  type ImportScope,
  importPrefix,
  isURLSpecifier,
  type rewriteImports,
  toNamespace,
} from "./imports.js";
import {
  AbstractFileResolve,
  CompositeResolve,
  ExternalLinkResolve,
  InternalModulesResolve,
  MarkdownLinkResolve,
  RelativePathResolve,
  VaultPathResolve,
  WikilinkResolve,
} from "./resolve.js";
import { loadStartupModules } from "./startup-modules.js";
import { MarkdownTranspile, TypeScriptTranspile } from "./transpile.js";

export const REQUIRE_TAG = Symbol("require");

export async function loadRequire(context: ModulesPlugin): Promise<void> {
  const {
      api: { requires },
      app,
      app: { workspace },
      language: { value: i18n },
      manifest: { id },
    } = context,
    tsTranspile = new TypeScriptTranspile(context),
    transpiles = [new MarkdownTranspile(context, tsTranspile), tsTranspile],
    cache = new AbstractFileResolve.Cache(context),
    resolve = new CompositeResolve([
      new InternalModulesResolve(context),
      new RelativePathResolve(context, transpiles, cache),
      new VaultPathResolve(context, transpiles, cache),
      new WikilinkResolve(context, transpiles, cache),
      new MarkdownLinkResolve(context, transpiles, cache),
      new ExternalLinkResolve(context, tsTranspile, `plugin:${id}`),
    ]);
  context.register(
    patchWindows(workspace, (self0) => patchRequire(context, self0, resolve)),
  );
  addCommand(context, () => i18n.t("commands.clear-cache"), {
    callback() {
      const { lastEvent } = app;
      (async (): Promise<void> => {
        await requires.get(activeSelf(lastEvent))?.invalidateAll();
      })().catch((error: unknown) => {
        activeSelf(lastEvent).console.error(error);
      });
    },
    icon: i18n.t("asset:commands.clear-cache-icon"),
    id: "clear-cache",
  });
  patchContextForEditor(context);
  patchContextForPreview(context);
  await Promise.all([
    patchContextForDataview(context),
    patchContextForTemplater(context),
  ]);
  await loadStartupModules(context);
}

function createRequire(
  ctx: ModulesPlugin,
  self0: typeof window,
  resolve: Resolve,
  oldRequire?: Require,
  sourceRoot = "",
): Require {
  async function invalidate(self2: Require, id: string): Promise<void> {
    const { aliased, aliases, cache, dependants, dependencies } = self2,
      id2 = aliased.get(id) ?? id,
      seen = new Set<string>(),
      ing = [...(aliases.get(id2) ?? [id2])];
    for (let cur = ing.shift(); cur !== void 0; cur = ing.shift()) {
      if (seen.has(cur)) {
        continue;
      }
      seen.add(cur);
      cache.delete(cur);
      const dependencies2 = dependencies.get(cur);
      for (const dep of dependencies2 ?? []) {
        dependants.get(dep)?.delete(cur);
      }
      dependencies2?.clear();
      for (const dep of dependants.get(cur) ?? []) {
        ing.push(...(aliases.get(dep) ?? [dep]));
      }
    }
    await Promise.all(
      [...seen].map(async (seen2) => self2.onInvalidate.emit(seen2)),
    );
  }
  function resolve0(
    self2: Require,
    id: string,
    resolved: Resolved | null,
  ): readonly [Resolved, ModuleCache] {
    if (!resolved) {
      throw new Error(
        ctx.language.value.t("errors.could-not-resolve-module", {
          id,
          interpolation: { escapeValue: false },
        }),
      );
    }
    const { id: id2 } = resolved,
      { aliased, aliases, cache } = self2,
      oldID = aliased.get(id);
    aliased.set(id, id2);
    (
      aliases.get(id2) ??
      (() => {
        const val = new Set([id2]);
        aliases.set(id2, val);
        return val;
      })()
    ).add(id);
    if (oldID !== void 0 && id2 !== oldID) {
      aliases.get(oldID)?.delete(id);
      invalidate(self2, id).catch((error: unknown) => {
        self0.console.error(error);
      });
    }
    if (resolved.cache === false) {
      cache.delete(id2);
    }
    return [
      resolved,
      cache.get(id2) ??
        (() => {
          const val = {};
          cache.set(id2, val);
          return val;
        })(),
    ];
  }

  function cache0(
    cache: ModuleCache,
    key: keyof ModuleCache,
    get: () => unknown,
  ): void {
    Object.defineProperty(cache, key, {
      configurable: true,
      enumerable: true,
      get,
    });
  }
  function depends(self1: Require, id: string, context: Context): void {
    const { dependencies, dependants } = self1,
      { parents } = context,
      parent = parents[parents.length - 1];
    if (parent === void 0) {
      return;
    }
    (
      dependencies.get(parent) ??
      (() => {
        const val = new Set<string>();
        dependencies.set(parent, val);
        return val;
      })()
    ).add(id);
    (
      dependants.get(id) ??
      (() => {
        const val = new Set<string>();
        dependants.set(id, val);
        return val;
      })()
    ).add(parent);
  }
  function preload(
    cleanup: Functions,
    resolved: Resolved,
    context: Context,
  ): void {
    const { cwd, id } = resolved,
      { cwds, parents } = context;
    parents.push(id);
    cleanup.push(() => {
      parents.pop();
    });
    cwds.push(cwd ?? null);
    cleanup.push(() => {
      cwds.pop();
    });
  }
  const importScopes = new Map<string, ImportScope>(),
    // Maps a module being loaded to the static dependency it is waiting for
    waiting = new Map<string, string>();
  let lastImportScope = 0;

  /**
   * Imports a dependency of a module.
   *
   * The dependency is resolved against its importer instead of the ambient
   * context, which may have changed since the importer started to load.
   */
  async function importDependency(
    importer: Resolved,
    id: string,
    opts: ImportOptions | undefined,
    isStatic: boolean,
  ): Promise<unknown> {
    const context = {
        cwds: [importer.cwd ?? null],
        parents: [importer.id],
      } satisfies Context,
      rd = await ret.resolve.aresolve(id, context),
      load = async (): Promise<unknown> => {
        depends(ret, rd?.id ?? id, context);
        return importResolved(resolve0(ret, rd?.id ?? id, rd), {
          commonJSInterop: opts?.commonJSInterop,
        });
      };
    if (!isStatic || !rd) {
      return load();
    }
    for (
      let cur: string | undefined = rd.id;
      cur !== void 0;
      cur = waiting.get(cur)
    ) {
      if (cur === importer.id) {
        throw new Error(
          ctx.language.value.t("errors.circular-import", {
            id: rd.id,
            interpolation: { escapeValue: false },
          }),
        );
      }
    }
    waiting.set(importer.id, rd.id);
    try {
      return await load();
    } finally {
      waiting.delete(importer.id);
    }
  }

  /**
   * Loads the static dependencies of a module and rewrites its code to use them.
   */
  async function linkImports(
    cleanup: Functions,
    rd: Resolved,
    opts: ImportOptions | undefined,
    reserved: readonly string[],
  ): Promise<readonly [prefix: string, code: string]> {
    const { code } = rd;
    if (normalizeURL(rd.id) !== null) {
      return ["", code];
    }
    const rewritten = await (
      await ctx.workerPool
    ).exec<typeof rewriteImports>("rewriteImports", [code]);
    if (!rewritten.rewritten) {
      return ["", code];
    }
    const defaults: unknown[] = [],
      namespaces: object[] = [];
    // One by one to keep the evaluation order
    for (const specifier of rewritten.specifiers) {
      const [namespace, default0] = toNamespace(
        await importDependency(rd, specifier, opts, true),
      );
      defaults.push(default0);
      namespaces.push(namespace);
    }
    const scopeID = String(lastImportScope++);
    importScopes.set(scopeID, {
      defaults,
      async dynamic(specifier) {
        const specifier2 = String(specifier);
        if (!isURLSpecifier(specifier2)) {
          return importDependency(rd, specifier2, opts, false);
        }
        // eslint-disable-next-line no-unsanitized/method -- same as the `import()` written in the module
        const ret2: unknown = await import(specifier2);
        return ret2;
      },
      namespaces,
    });
    cleanup.push(() => {
      importScopes.delete(scopeID);
    });
    return [
      importPrefix(
        rewritten,
        `self[${escJSStr(ctx.settings.value.requireName)}][${escJSStr(
          IMPORT_SCOPES,
        )}].get(${escJSStr(scopeID)})`,
        namespaces,
        reserved,
      ),
      rewritten.code,
    ];
  }

  async function importResolved(
    [rd, cache]: readonly [Resolved, ModuleCache],
    opts: ImportOptions | undefined,
  ): Promise<unknown> {
    const cleanup = new Functions({ async: false, settled: true });
    try {
      const { id, value } = rd,
        key =
          (opts?.commonJSInterop ?? true) ? "esModuleWithCommonJS" : "esModule";
      if (key in cache) {
        return cache[key];
      }
      if ("value" in rd) {
        cache0(cache, key, () => value);
        return value;
      }
      const aloader = promisePromise<unknown>();
      cache0(cache, key, async () => (await aloader).promise);
      const loader = await aloader;
      loader.resolve(
        (async (): Promise<unknown> => {
          const interop = key === "esModuleWithCommonJS",
            interopPrefix = interop
              ? [
                  'export let module={exports:Object.defineProperty({},Symbol.toStringTag,{configurable:!0,enumerable:!1,value:"Module",writable:!0})}',
                  "let{exports}=module",
                  'let{process}=self;process??={env:{NODE_DEV:"production"}}',
                  `let{app}=self[${escJSStr(ctx.settings.value.requireName)}]`,
                  "",
                ].join(";")
              : "",
            [importsPrefix, code] = await linkImports(
              cleanup,
              rd,
              opts,
              interop ? ["module"] : [],
            ),
            url = URL.createObjectURL(
              new Blob(
                [
                  await (
                    await ctx.workerPool
                  ).exec<typeof attachSourceMap>("attachSourceMap", [
                    {
                      code,
                      id,
                      prefix: `${interopPrefix}${importsPrefix}`,
                      sourceRoot,
                      type: "module",
                    },
                  ]),
                ],
                { type: "text/javascript" },
              ),
            );
          cleanup.push(() => {
            URL.revokeObjectURL(url);
          });
          const { importTimeout } = ctx.settings.value;
          preload(cleanup, rd, ret.context);
          let ret2: unknown = await Promise.race([
            // eslint-disable-next-line no-unsanitized/method -- blob: URL from in-code compilation, not user input; dynamic import is inherent to the require feature
            import(url),
            ...(importTimeout === 0
              ? []
              : [
                  (async (): Promise<never> => {
                    await sleep2(self0, importTimeout);
                    throw new Error(
                      ctx.language.value.t("errors.timeout-loading-module", {
                        id,
                        interpolation: { escapeValue: false },
                      }),
                    );
                  })(),
                ]),
          ]);
          if (interop) {
            const mod = isPrimitive(ret2)
                ? Object.assign({}, ret2 ?? {})
                : ret2,
              { exports: exports0 } = launderUnchecked<AnyObject>(
                launderUnchecked<AnyObject>(mod)["module"],
              ),
              exports = isPrimitive(exports0)
                ? Object.assign({}, exports0 ?? {})
                : exports0,
              functions = new Map();
            if (!isPrimitive(exports)) {
              Reflect.defineProperty(exports, Symbol.toStringTag, {
                configurable: false,
                enumerable: false,
                value: "Module",
                writable: false,
              });
            }
            ret2 = new Proxy(exports, {
              defineProperty(target, property, attributes): boolean {
                if (
                  !(attributes.configurable ?? true) &&
                  !Reflect.defineProperty(target, property, attributes)
                ) {
                  return false;
                }
                return Reflect.defineProperty(mod, property, attributes);
              },
              deleteProperty(target, property): boolean {
                const own = Reflect.getOwnPropertyDescriptor(target, property);
                if (
                  !(own?.configurable ?? true) &&
                  !Reflect.deleteProperty(target, property)
                ) {
                  return false;
                }
                return Reflect.deleteProperty(mod, property);
              },
              get(target, property, receiver): unknown {
                const own = Reflect.getOwnPropertyDescriptor(target, property);
                if (
                  Reflect.has(target, property) ||
                  (!(own?.configurable ?? true) &&
                    (!(own?.writable ?? true) || (own?.set && !own.get)))
                ) {
                  return Reflect.get(target, property, receiver);
                }
                const ret3: unknown = Reflect.get(
                  mod,
                  property,
                  receiver === target ? mod : receiver,
                );
                if (typeof ret3 === "function") {
                  const ret4 = ret3;

                  return (
                    functions.get(ret3) ??
                    (() => {
                      function fn(
                        this: unknown,
                        ...args: readonly unknown[]
                      ): unknown {
                        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard: undefined when invoked without new; native TS mis-types new.target
                        if (new.target) {
                          return Reflect.construct(
                            ret4,
                            args,
                            new.target === fn ? ret4 : new.target,
                          );
                        }
                        return Reflect.apply(
                          ret4,
                          this === ret2 ? mod : this,
                          args,
                        );
                      }
                      functions.set(ret3, fn);
                      return fn;
                    })()
                  );
                }
                return ret3;
              },
              getOwnPropertyDescriptor(
                target,
                property,
              ): PropertyDescriptor | undefined {
                let ret3 = Reflect.getOwnPropertyDescriptor(mod, property);
                if (
                  ret3 &&
                  !(ret3.configurable ?? true) &&
                  !Reflect.defineProperty(target, property, ret3)
                ) {
                  ret3 = void 0;
                }
                return (
                  ret3 ?? Reflect.getOwnPropertyDescriptor(target, property)
                );
              },
              getPrototypeOf(_target): object | null {
                return Reflect.getPrototypeOf(mod);
              },
              has(target, property): boolean {
                return (Reflect.getOwnPropertyDescriptor(target, property)
                  ?.configurable ?? true)
                  ? Reflect.has(mod, property) || Reflect.has(target, property)
                  : Reflect.has(target, property);
              },
              isExtensible(target): boolean {
                return Reflect.isExtensible(target);
              },
              ownKeys(target): ArrayLike<string | symbol> {
                return [
                  ...new Set(
                    [
                      Reflect.ownKeys(target),
                      Reflect.ownKeys(mod),
                      Reflect.ownKeys(target).filter(
                        (key2) =>
                          !(
                            Reflect.getOwnPropertyDescriptor(target, key2)
                              ?.configurable ?? true
                          ),
                      ),
                    ].flat(),
                  ),
                ];
              },
              preventExtensions(target): boolean {
                return Reflect.preventExtensions(target);
              },
              set(target, property, newValue, receiver): boolean {
                const own = Reflect.getOwnPropertyDescriptor(target, property);
                if (
                  !(own?.configurable ?? true) &&
                  (!(own?.writable ?? true) || (own?.get && !own.set)) &&
                  !Reflect.set(target, property, newValue, receiver)
                ) {
                  return false;
                }
                return Reflect.set(
                  mod,
                  property,
                  newValue,
                  receiver === target ? mod : receiver,
                );
              },
              setPrototypeOf(_0, proto): boolean {
                return Reflect.setPrototypeOf(mod, proto);
              },
            } satisfies Required<
              Omit<ProxyHandler<typeof exports>, "apply" | "construct">
            >);
          }
          return ret2;
        })(),
      );
      return await loader.promise;
    } finally {
      cleanup.call();
    }
  }

  const ret: Require = Object.assign(
    (id0: string, opts?: RequireOptions) => {
      const cleanup = new Functions({ async: false, settled: true });
      try {
        const {
            context,
            context: { cwds },
            resolve: resolve1,
          } = ret,
          cwd = opts?.cwd;
        if (cwd !== void 0) {
          cwds.push(cwd);
          cleanup.push(() => {
            cwds.pop();
          });
        }
        depends(ret, id0, context);
        const [rd, cache] = resolve0(ret, id0, resolve1.resolve(id0, context)),
          { code, compiledSyncCode, id, value } = rd;
        if ("commonJS" in cache) {
          return cache.commonJS;
        }
        if ("value" in rd) {
          cache0(cache, "commonJS", () => value);
          return value;
        }
        const module = {
          exports: Object.defineProperty({}, Symbol.toStringTag, {
            configurable: true,
            enumerable: false,
            value: "Module",
            writable: true,
          }),
        };
        cache0(cache, "commonJS", () => module.exports);
        try {
          if (compiledSyncCode === void 0) {
            parse(code, {
              allowAwaitOutsideFunction: false,
              allowHashBang: true,
              allowImportExportEverywhere: false,
              allowReserved: true,
              allowReturnOutsideFunction: false,
              allowSuperOutsideMethod: false,
              ecmaVersion: "latest",
              locations: false,
              preserveParens: false,
              ranges: false,
              sourceType: "script",
            });
          }
          preload(cleanup, rd, context);
          new self0.Function(
            "module",
            "exports",
            "process",
            "app",
            compiledSyncCode ??
              attachFunctionSourceMap(
                self0.Function,
                `${PRECOMPILE_SYNC_PREFIX}${code}`,
                {
                  deletions: PRECOMPILE_SYNC_PREFIX.split("").map(
                    (_0, idx) => ({
                      column: idx,
                      line: 1,
                    }),
                  ),
                  file: id,
                  sourceRoot: `${sourceRoot}${sourceRoot && "/"}${id}`,
                },
              ),
          )(
            module,
            module.exports,
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime guard: environments (e.g. mobile WebView) may lack process; types declare it non-optional
            self0.process ?? { env: { NODE_DEV: "production" } },
            ret.app,
          );
          const { exports } = module;
          if (!isPrimitive(exports)) {
            Reflect.defineProperty(exports, Symbol.toStringTag, {
              configurable: false,
              enumerable: false,
              value: "Module",
              writable: false,
            });
          }
          return exports;
        } catch (error) {
          cache0(cache, "commonJS", () => {
            throw error;
          });
          throw error;
        }
      } finally {
        cleanup.call();
      }
    },
    {
      [IMPORT_SCOPES]: importScopes,
      [REQUIRE_TAG]: true,
      aliased: new Map(),
      aliases: new Map(),
      app: ctx.app,
      cache: new Map(),
      context: { cwds: [], parents: [] } satisfies Context,
      dependants: new Map(),
      dependencies: new Map(),
      async import(id0: string, opts?: ImportOptions) {
        const cleanup = new Functions({ async: false, settled: true });
        try {
          const {
              context,
              context: { cwds },
              resolve: resolve1,
            } = ret,
            cwd = opts?.cwd;
          if (cwd !== void 0) {
            cwds.push(cwd);
            cleanup.push(() => {
              cwds.pop();
            });
          }
          depends(ret, id0, context);
          return await importResolved(
            resolve0(ret, id0, await resolve1.aresolve(id0, context)),
            opts,
          );
        } finally {
          cleanup.call();
        }
      },
      async invalidate(id: string) {
        await invalidate(ret, id);
        await resolve.invalidate(id);
      },
      async invalidateAll() {
        const { aliased, aliases, cache, dependants, dependencies } = ret,
          ids = [...cache.keys()];
        clearProperties(cache);
        clearProperties(dependants);
        clearProperties(dependencies);
        clearProperties(aliased);
        clearProperties(aliases);
        await Promise.all(ids.map(async (id) => ret.onInvalidate.emit(id)));
        await resolve.invalidateAll();
      },
      onInvalidate:
        oldRequire?.onInvalidate ??
        new EventEmitterLite<readonly [id: string]>(),
      resolve,
    },
  );
  resolve.onInvalidate.listen(async (id) => invalidate(ret, id));
  return ret;
}

function patchRequire(
  context: ModulesPlugin,
  self0: typeof window,
  resolve: Resolve,
): () => void {
  const { settings } = context;
  let destroyer = noop;
  const functions = new Functions({ async: false, settled: true });
  try {
    functions.push(() => {
      destroyer();
    });
    destroyer = createAndSetRequire(
      context,
      self0,
      settings.value.requireName,
      resolve,
    );
    functions.push(
      settings.onMutate(
        (set) => set.requireName,
        (cur) => {
          destroyer();
          destroyer = createAndSetRequire(context, self0, cur, resolve);
        },
      ),
    );
    return () => {
      functions.call();
    };
  } catch (error) {
    functions.call();
    throw error;
  }
}

function createAndSetRequire(
  context: ModulesPlugin,
  self0: typeof window,
  name: string,
  resolve: Resolve,
): () => void {
  const {
      api: { requires },
      manifest: { id },
    } = context,
    req = createRequire(
      context,
      self0,
      resolve,
      requires.get(self0),
      `plugin:${id}`,
    );
  requires.set(self0, req);
  if (name in self0 || name === "require") {
    return around(self0, {
      require(next) {
        return Object.assign(function fn(
          this: typeof self0 | undefined,
          ...args: Parameters<typeof next>
        ): ReturnType<typeof next> {
          try {
            const args2 = [...args];

            if (args2[1]) {
              args2[1] = Object.assign(() => {}, args2[1]);
            }
            return next.apply(this, args);
          } catch (error) {
            /* @__PURE__ */ self0.console.debug(error);
            return req(...args);
          }
        }, req) as unknown as typeof window.require;
      },
      toString: aroundIdentityFactory(),
    });
  }
  try {
    Object.defineProperty(self0, name, {
      configurable: true,
      enumerable: true,
      value: req,
      writable: false,
    });
    return () => {
      if (Reflect.get(self0, name, self0) === req) {
        Reflect.deleteProperty(self0, name);
      }
    };
  } catch (error) {
    self0.console.error(error);
    return createAndSetRequire(context, self0, "require", resolve);
  }
}

import { describe, expect, it } from "vitest";

import type { JavaScriptApplicationGraph } from "../../../../src/domain/javascript/javascriptApplicationGraph.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

import {
  findChunkNode,
  findGraphEdge,
  findModuleNodeByKey,
  reconstructJavaScriptFixture,
  writeFixtureFiles,
} from "../../../support/javascriptApplicationFixture.js";

describe("Webpack and Rspack runtime adapters", () => {
  it("recovers runtime entry modules, async chunks, and factory require aliases", async () => {
    const root = await bundlerFixture();
    const result = await reconstructJavaScriptFixture(root);
    const graph = result.graph;

    const webpackEntry = findChunkNode(
      graph,
      "webpackChunkcustomPortal",
      "main",
    );
    const webpackLazy = findChunkNode(
      graph,
      "webpackChunkcustomPortal",
      "lazy",
    );
    const webpackModule = findModuleNodeByKey(graph, "10");
    const rspackEntry = findChunkNode(
      graph,
      "rspackChunkcustomPortal",
      "editor",
    );
    const rspackModel = findChunkNode(
      graph,
      "rspackChunkcustomPortal",
      "model",
    );
    const rspackModule = findModuleNodeByKey(graph, "src/entry.ts");

    expect(webpackEntry?.observations[0]?.properties).toMatchObject({
      bundler: "webpack",
      runtime_require_name: "__webpack_require__",
      runtime_module_cache_status: "not-observed",
      entry_module_keys: ["10", "missing"],
      async_chunk_keys: ["lazy", "missing"],
      unknown_async_chunk_keys: 1,
    });
    expect(webpackModule?.observations[0]?.properties).toMatchObject({
      factory_require_name: "__webpack_require__",
      runtime_entry: true,
      chunk_keys: ["main"],
    });
    expect(rspackEntry?.observations[0]?.properties).toMatchObject({
      bundler: "rspack",
      runtime_require_name: "r",
      runtime_module_cache_status: "not-observed",
      entry_module_keys: ["src/entry.ts"],
      async_chunk_keys: ["model"],
    });
    expect(rspackModule?.observations[0]?.properties).toMatchObject({
      factory_require_name: "r",
      runtime_entry: true,
    });

    expect(
      findGraphEdge(graph, webpackEntry, webpackModule, "loads"),
    ).toMatchObject({
      properties: expect.objectContaining({
        kind: "bundler-entry-module",
        resolution_status: "resolved",
      }),
    });
    expect(
      findGraphEdge(graph, webpackEntry, webpackLazy, "imports"),
    ).toMatchObject({
      properties: expect.objectContaining({
        kind: "bundler-async-chunk",
        resolution_status: "resolved",
      }),
    });
    expect(
      findGraphEdge(graph, webpackModule, webpackLazy, "imports"),
    ).toMatchObject({
      properties: expect.objectContaining({
        kind: "dynamic-import",
        specifier: "chunk:lazy",
        resolved_path: "renderer/chunks/runtime.js#chunk:lazy",
      }),
    });
    expect(
      findGraphEdge(graph, rspackEntry, rspackModel, "imports"),
    ).toMatchObject({
      properties: expect.objectContaining({
        kind: "bundler-async-chunk",
        resolution_status: "resolved",
      }),
    });
    expect(
      findGraphEdge(graph, rspackModule, rspackModel, "imports"),
    ).toMatchObject({
      properties: expect.objectContaining({
        kind: "dynamic-import",
        specifier: "chunk:model",
      }),
    });

    for (const [kind, relation] of [
      ["module", "loads"],
      ["chunk", "imports"],
    ] as const) {
      const missing = graph.nodes.find(
        (node) =>
          node.kind === `javascript-${kind}` &&
          node.observations.some(
            ({ properties }) =>
              properties.semantic_role === `bundler-${kind}-reference` &&
              properties[`${kind}_key`] === "missing" &&
              properties.resolution_status === "not-found",
          ),
      );
      expect(
        findGraphEdge(graph, webpackEntry, missing, relation),
      ).toMatchObject({
        evidence: { confidence: "low" },
        properties: { resolution_status: "not-found" },
      });
    }
    expect(
      graph.edges.some(
        ({ relation, properties }) =>
          relation === "imports" &&
          properties.kind === "require" &&
          properties.specifier === "lazy",
      ),
    ).toBe(false);

    // A startup callback receives its registration's loader, so its keys name
    // that runtime's modules rather than packages.
    expect(findReference(graph, "require", "10")).toMatchObject({
      target_node_id: webpackModule?.node_id,
      properties: { resolved_path: "renderer/chunks/runtime.js#module:10" },
    });
    expect(findReference(graph, "require", "src/entry.ts")).toMatchObject({
      target_node_id: rspackModule?.node_id,
      properties: {
        resolved_path: "renderer/chunks/runtime.js#module:src/entry.ts",
      },
    });
    // No registration of the runtime holds `missing`, as the bundler runtime
    // edges above report; the key is neither a package nor a URL.
    for (const [kind, specifier] of [
      ["require", "missing"],
      ["dynamic-import", "chunk:missing"],
    ] as const)
      expect(findReference(graph, kind, specifier)?.properties).toMatchObject({
        resolved_path: null,
        resolution_status: "not-found",
      });
  });
});

describe("Webpack and Rspack bundle keys", () => {
  it("leaves keys that another chunk file registers unlinked but not absent", async () => {
    const root = await createTestTempDirectory("rea-bundler-split-chunks-");
    await writeFixtureFiles(root, {
      "main.js": `
        (self.webpackChunkapp = self.webpackChunkapp || []).push([
          ["main"],
          {
            10: (module, exports, __webpack_require__) => {
              exports.lazy = () => __webpack_require__.e("lazy").then(
                __webpack_require__.bind(__webpack_require__, 20)
              );
              exports.missing = () => __webpack_require__(30);
            }
          },
          (__webpack_require__) => { __webpack_require__(10); }
        ]);
      `,
      "lazy.js": `
        (self.webpackChunkapp = self.webpackChunkapp || []).push([
          ["lazy"],
          { 20: (module) => { module.exports = "lazy"; } }
        ]);
      `,
      // Authored specifiers with a chunk: scheme are not bundle keys.
      "authored.mjs": `
        import bar from "chunk:bar";
        export const lazy = () => import("chunk:lazy");
        export { bar };
      `,
      "authored.cjs": `module.exports = require("chunk:baz");`,
    });
    const { graph } = await reconstructJavaScriptFixture(root);

    // lazy.js registers chunk `lazy` and module 20 for the same runtime, but
    // registrations are linked within one file only.
    for (const [kind, specifier, registered] of [
      ["require", "20", findModuleNodeByKey(graph, "20")],
      [
        "dynamic-import",
        "chunk:lazy",
        findChunkNode(graph, "webpackChunkapp", "lazy"),
      ],
    ] as const) {
      expect(registered?.observations[0]?.properties.path).toBe("lazy.js");
      expect(
        findReference(graph, kind, specifier, "main.js")?.properties,
      ).toMatchObject({
        resolved_path: null,
        resolution_status: "unavailable",
      });
    }
    expect(
      findReference(graph, "require", "30", "main.js")?.properties,
    ).toMatchObject({ resolved_path: null, resolution_status: "not-found" });
    for (const [kind, specifier] of [
      ["static-import", "chunk:bar"],
      ["dynamic-import", "chunk:lazy"],
    ] as const)
      expect(
        findReference(graph, kind, specifier, "authored.mjs")?.properties,
      ).toMatchObject({ resolution_status: "external" });
    expect(
      findReference(graph, "require", "chunk:baz", "authored.cjs")?.properties,
    ).toMatchObject({ resolution_status: "external" });
  });

  it("links a startup callback key only within its own runtime", async () => {
    const root = await createTestTempDirectory("rea-bundler-startup-scope-");
    await writeFixtureFiles(root, {
      "bundle.js": `
        globalThis.webpackChunkA.push([["x"], {
          1: (module) => { module.exports = "a"; },
          3: (module) => { module.exports = "a3"; }
        }]);
        globalThis.webpackChunkB.push([["b"], {
          1: (module) => { module.exports = "b"; }
        }, (req) => { req(1); req(3); req.e("x"); }]);
      `,
    });
    const { graph } = await reconstructJavaScriptFixture(root);
    const runtimeModule = (runtime: string, key: string) =>
      graph.nodes.find(
        ({ identity }) =>
          identity.strategy === "artifact-local-key" &&
          identity.namespace === `${runtime}:module` &&
          identity.key === key,
      );

    // Runtime B's callback receives B's loader. Runtime A registers module 3
    // and chunk x in the same file, but not in B's registry.
    expect(findReference(graph, "require", "1")?.target_node_id).toBe(
      runtimeModule("webpackChunkB", "1")?.node_id,
    );
    for (const [kind, specifier, other] of [
      ["require", "3", runtimeModule("webpackChunkA", "3")],
      ["dynamic-import", "chunk:x", findChunkNode(graph, "webpackChunkA", "x")],
    ] as const) {
      const reference = findReference(graph, kind, specifier);
      expect(reference?.properties).toMatchObject({
        resolved_path: null,
        resolution_status: "not-found",
      });
      expect(other).toBeDefined();
      expect(reference?.target_node_id).not.toBe(other?.node_id);
    }
  });

  it("keeps a module key unmatched when the loader's runtime is unknown", async () => {
    const root = await createTestTempDirectory("rea-bundler-saved-loader-");
    await writeFixtureFiles(root, {
      "bundle.js": `
        let saved;
        globalThis.webpackChunkA.push([["a"], {
          1: (module) => { module.exports = "a"; }
        }, (req) => { saved = req; }]);
        saved(1);
      `,
    });
    const { graph } = await reconstructJavaScriptFixture(root);

    // The call outside every registration does not establish which runtime's
    // registry the saved loader reads, so the key is neither linked nor absent.
    expect(findReference(graph, "require", "1")?.properties).toMatchObject({
      resolved_path: null,
      resolution_status: "unavailable",
    });
  });
});

describe("esbuild and Vite runtime adapters", () => {
  it("recovers esbuild wrapper modules and Vite preload dependencies", async () => {
    const root = await esmRuntimeFixture();
    const { graph } = await reconstructJavaScriptFixture(root);
    const commonJsModule = findModuleNodeByKey(graph, "src/dep.js");
    const esmModule = findModuleNodeByKey(graph, "src/core.js");

    expect(commonJsModule?.observations[0]?.properties).toMatchObject({
      bundler: "esbuild",
      runtime: "esbuild-commonjs",
      module_key: "src/dep.js",
    });
    expect(esmModule?.observations[0]?.properties).toMatchObject({
      bundler: "esbuild",
      runtime: "esbuild-esm",
      module_key: "src/core.js",
    });
    const dependencies = graph.edges.filter(
      ({ relation, properties }) =>
        relation === "imports" &&
        properties.kind === "dynamic-import" &&
        ["./feature.js", "./main.css"].includes(String(properties.specifier)),
    );
    expect(
      dependencies.map(({ properties }) => properties.specifier).sort(),
    ).toEqual(["./feature.js", "./main.css"]);
    expect(
      dependencies.find(
        ({ properties }) => properties.specifier === "./feature.js",
      )?.properties,
    ).toMatchObject({
      resolution_status: "resolved",
      resolved_path: "feature.js",
    });
    expect(
      dependencies.find(
        ({ properties }) => properties.specifier === "./main.css",
      )?.properties,
    ).toMatchObject({
      resolution_status: "unavailable",
      candidate_path: "main.css",
    });
  });
});

const bundlerFixture = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-bundler-adapters-");
  await writeFixtureFiles(root, {
    "renderer/chunks/runtime.js": `
      // A cache-like name here is not evidence about either registration.
      const documentation = "__webpack_module_cache__";
      (globalThis["webpackChunkcustomPortal"] = globalThis["webpackChunkcustomPortal"] || []).push([
        ["main"],
        {
          10: (module, exports, __webpack_require__) => {
            const direct = __webpack_require__(11);
            const lazy = __webpack_require__.e("lazy").then(
              __webpack_require__.bind(__webpack_require__, 20)
            );
            const missing = __webpack_require__.e("missing");
            const dynamicChunk = window.name;
            __webpack_require__.e(dynamicChunk);
            exports.start = () => [direct, lazy, missing];
          },
          11: (module) => { module.exports = "direct"; }
        },
        (__webpack_require__) => {
          __webpack_require__.O(0, ["main"], () => __webpack_require__(10));
          __webpack_require__("missing");
        }
      ]);
      (globalThis["webpackChunkcustomPortal"] = globalThis["webpackChunkcustomPortal"] || []).push([
        ["lazy"],
        {
          20: (module) => {
            // A marker in a different registration must not be inherited.
            const documentation = "installedModules";
            module.exports = "lazy";
          }
        }
      ]);
      (self.rspackChunkcustomPortal = self.rspackChunkcustomPortal || []).push([
        ["editor"],
        {
          "src/entry.ts": (module, exports, r) => {
            r.e("model").then(r.bind(r, "src/model.ts"));
            exports.render = () => r("src/model.ts");
          }
        },
        (r) => { r("src/entry.ts"); }
      ]);
      (self.rspackChunkcustomPortal = self.rspackChunkcustomPortal || []).push([
        ["model"],
        {
          "src/model.ts": (module) => { module.exports = "model"; }
        }
      ]);
    `,
  });
  return root;
};

const esmRuntimeFixture = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-esm-runtime-adapters-");
  await writeFixtureFiles(root, {
    "main.js": `
      const __vite__mapDeps = (indexes, map = __vite__mapDeps, dependencies =
        (map.f || (map.f = ["./feature.js", "./main.css"]))) =>
        indexes.map((index) => dependencies[index]);
      const require_dep = __commonJS({
        "src/dep.js"(exports, module) {
          module.exports = { value: 1 };
        }
      });
      const init_core = __esm({
        "src/core.js"() {
          require_dep();
        }
      });
      __vite__mapDeps([0, 1]);
      init_core();
    `,
    "feature.js": "export const feature = true;",
    "main.css": ".app { color: green; }",
  });
  return root;
};

/** Find the static reference edge for one specifier, optionally in one file. */
const findReference = (
  graph: JavaScriptApplicationGraph,
  kind: string,
  specifier: string,
  path?: string,
) =>
  graph.edges.find(
    ({ relation, properties, evidence: { location } }) =>
      relation === "imports" &&
      properties.kind === kind &&
      properties.specifier === specifier &&
      (path === undefined ||
        (location.available &&
          location.value.kind === "source-range" &&
          location.value.source === path)),
  );

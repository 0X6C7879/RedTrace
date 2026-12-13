# FGS 3D overview vendor files

Pinned upstream: `3d-force-graph@1.80.3`, `three@0.187.0`. Load
`three.min.js` before `3d-force-graph.min.js` with ordinary local script tags.
They expose `window.THREE` and `window.ForceGraph3D`.

The official force-graph browser bundle embeds another Three copy. These are
one-time minified IIFE builds of the official npm module distributions:
force-graph externalizes `three` and `three/webgpu` to the same `THREE` global.
The Three entry exports its WebGL core plus `WebGPURenderer`, required by the
upstream renderer's static imports. Graphs still use WebGL by default. Three's
core module appears once. Upstream implementation is unchanged.

`overview-sources.json` records package versions, registry tarball integrity,
verified SHA-256 source hashes, and output hashes/sizes. `overview-LICENSES.txt`
preserves licenses for all included packages. `overview-build-lock.json` pins
the one-time build and runtime dependency tree; it is not an app install lock.

## Reproduce outside the repository

Create a temporary directory. Save `overview-build-lock.json` as
`package-lock.json`; use the root package metadata below as `package.json`.
Run `npm ci --ignore-scripts --no-audit --no-fund`. No build tooling is required
when running RedTrace.

```json
{
  "private": true,
  "type": "module",
  "dependencies": {
    "3d-force-graph": "1.80.3",
    "three": "0.187.0",
    "rollup": "4.70.2",
    "@rollup/plugin-node-resolve": "16.1.0",
    "@rollup/plugin-commonjs": "29.1.1",
    "@rollup/plugin-terser": "1.1.0"
  }
}
```

Save this as `three-entry.mjs`:

```js
export * from 'three';
export { WebGPURenderer } from 'three/webgpu';
```

Save this as `build.mjs`, then run `node build.mjs`:

```js
import { rollup } from 'rollup';
import { nodeResolve } from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import terser from '@rollup/plugin-terser';
import { writeFileSync } from 'node:fs';
const modules = {};
for (const [name, input, external] of [
  ['three', './three-entry.mjs', []],
  ['3d-force-graph', './node_modules/3d-force-graph/dist/3d-force-graph.mjs', ['three', 'three/webgpu']]
]) {
  const bundle = await rollup({ input, external, plugins: [nodeResolve(), commonjs()], onwarn(warning, warn) {
    if (warning.code !== 'CIRCULAR_DEPENDENCY') warn(warning);
  }});
  const output = await bundle.generate({
    format: 'iife', name: name === 'three' ? 'THREE' : 'ForceGraph3D',
    globals: { three: 'THREE', 'three/webgpu': 'THREE' },
    plugins: [terser({ format: { comments: /^!|@license|@preserve/ } })],
    banner: name === 'three'
      ? '/*! Three.js 0.187.0 (MIT), core + WebGPURenderer. See overview-LICENSES.txt and overview-README.md. */'
      : '/*! 3d-force-graph 1.80.3 (MIT), external THREE. See overview-LICENSES.txt and overview-README.md. */'
  });
  const chunk = output.output.find(part => part.type === 'chunk');
  modules[name] = Object.keys(chunk.modules);
  writeFileSync(name + '.min.js', chunk.code);
  console.log(name, Buffer.byteLength(chunk.code), 'bytes', modules[name].length, 'modules');
  await bundle.close();
}
writeFileSync('bundle-modules.json', JSON.stringify(modules, null, 2) + '\n');

```

## Integration notes

Use `new ForceGraph3D(container, { controlType: 'orbit' })`; size with
`.width(container.clientWidth).height(container.clientHeight)`. Observe the
container when the view becomes visible and when its dimensions change.
`.pauseAnimation()` / `.resumeAnimation()` stop and restart animation and
interaction. `._destructor()` empties the graph, disposes the scene resources,
controls, renderer, composer and drag controls. Pause when hidden, destroy when
discarding the instance.

`graphData({ nodes, links })` mutates nodes (layout fields) and links
(`source`/`target` become node objects). Pass projection copies; keep API data
independent of renderer state. Node/link labels allow HTML; build an HTMLElement
using `textContent` for API-supplied names. Built-in navigation supports rotate,
zoom and pan; `.cameraPosition()` and `.zoomToFit()` support drilling and reset.

Both globals and the WebGL renderer were smoke-tested in Chromium with two nodes
and one edge, including resize, pause/resume and destruction.

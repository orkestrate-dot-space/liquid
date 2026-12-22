# @liquid/ui

`@liquid/ui` is the shell: a page at `/` whose panels are ES modules registered by components
(`liquidUi.panel`) and swapped live in the open page. `@liquid/ui/panels/components`, `.../versions` and
`.../tokens` are the standard panels: the loaded components, the generations (with rollback), and tokens.

## Experimental: `@liquid/ui/projection`

Domain-agnostic primitives for a versioned UI projection, with no product strings or imports:

- **Generations**: `commitUiGeneration(home, dir, { note?, stack? })` copies a directory into
  `<home>/ui-generations/gen-N/` and makes it active; `resolveUiAssetPath(home, fallbackDir, gen | 'active' | null, rel)`
  resolves a preview file (rejecting `..`, absolute and backslash paths); `rollbackUiGeneration(home, gen)` reactivates an older one.
- **Plugins**: `liquid-plugin.json` manifests installed under `<home>/plugins/<id>/` with `addPlugin(home, src, { hostContract })`
  (the caller's host contract is required; the major version must match), `listPlugins`, `removePlugin`, `validatePluginManifest`.
- **Tree and contract**: `buildProjectionTree(input)` describes the live projection, and
  `checkProjectionContract(tree, requiredEndpoints)` returns `{ ok, missing }`.

The caller supplies the contract version, endpoints, events, slots, runs and the stack label. Experimental: the API may change.

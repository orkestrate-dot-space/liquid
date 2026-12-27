# Liquid Plugins

Liquid itself is a tiny, language-neutral Rust microkernel + CLI app manager.
Official plugins live in the companion monorepo **`orkestrate-dot-space/liquid-plugins`**:

- **Builders (optional language ergonomics)**: `typescript`, `python`, `blood`
- **Core replaceable parts**: `storage`, `history`, `http`, `files`
- **Extras & primitives**: `handles`, `bus`, `web`, `memory`, `pipes`
- **Editable CLI command overrides**: `update`, `install`, `uninstall`, `run`, `remove`, `list`, `apply`

Add any plugin to an app with `liquid add <name>` (or `liquid add -g <name>` for Liquid itself), or from any Git repo with `liquid add <owner>/<repo>[#subpath][@ref]`.

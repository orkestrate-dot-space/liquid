# Contributing

Liquid is split across two repositories:

- **`liquid`** (this repo): the single zero-dependency Rust binary (`src/`), docs (`docs/`), and integration tests
  (`tests/`).
- **[`liquid-plugins`](https://github.com/orkestrate-dot-space/liquid-plugins)**: official language builders
  (`typescript`, `python`, `blood`), core replacers (`storage`, `history`, `http`, `web`, `files`, `pipes`), shared
  primitives (`handles`, `bus`), templates, and editable CLI command overrides.

Building `liquid` needs only **Rust** (and Git at runtime):

```sh
./build.sh       # runs cargo build --release -> target/release/liquid
cargo test
```

Running the full integration test suite (`tests/`) also uses Bun, Python 3, and (for the Blood suite on Linux/Mac)
Blood and Clang:

```sh
bun test         # tests target/release/liquid from the outside, as people use it
```

- Keep each change small and about one thing. Add a test that fails without it.
- The tests in `tests/` use Liquid from the outside, as people and agents do. They have to pass on Linux, Mac and
  Windows. The tests for `pipes` and for Blood run on Linux and Mac only.
- `tests/promises.spec.ts` tests what Liquid promises its users. Never weaken its assertions.
- On Linux, `./build.sh` links against the system's C library. Released builds use musl instead, so they run on any
  distribution: see [.github/workflows/release.yml](.github/workflows/release.yml).
- `tests/readme.sh ADDRESS` follows the front page step by step on a machine without Liquid. `ADDRESS` is where the
  release files are.
- If you change something people see, update the guides too: `docs/` and `README.md` (here), or the plugin's
  `README.md` in `liquid-plugins`.
- Before you add a feature, ask whether a plugin could do it. If so, put it in a plugin.

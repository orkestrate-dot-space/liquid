# @liquid/trials

Forks the running system into a sandboxed copy (bwrap), loads candidate components into it, scores it with a metric
pinned at creation, and promotes a passing candidate live. `replace` (config or per trial) swaps components in the
copy, e.g. a mock runtime so a trial runs offline. `@liquid/trials/panel` is its UI panel.

A candidate, and each file given as `replace`, is copied with the local code files it imports, and `promote` loads a copy the sandbox cannot write. The
component keeps its config. A trial token's candidate may not import a local code file outside `sources`; packages,
absolute paths and non-code files are not checked. A hostile candidate can fake its own trial's results, so read a
candidate before you promote it. Limits: [docs/guarantees.md](../../docs/guarantees.md).

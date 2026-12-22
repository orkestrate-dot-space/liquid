# @liquid/sandbox

`bwrapArgs(spec)`: the bwrap command line for a process that sees only what it is given (read-only and read-write
binds, masked paths, a cleared environment, no network unless asked). `LIQUID_ROOT` is bound read-only in every box.

# @liquid/cli

`bin/liquid`: `start --dir D --manifest M.json`, `core list|load|unload|generations|rollback|stop` over the control
socket (works even when every component is broken), and every command the running components register.
When no core is running (say, a component kills it at every start), `core generations --offline` and
`core rollback N --offline` work on the data dir itself. The rollback makes a new generation that the next start
loads; unlike a live rollback it cannot tell whether the components start, and it is refused while a core runs.
A product builds its own CLI with `runCli(argv, { name, help, resolveStart })`. With `LIQUID_URL` and
`LIQUID_TOKEN` set it acts as a scoped client and shows only what the token may run.

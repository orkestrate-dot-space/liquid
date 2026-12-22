# @liquid/http

A component that serves the system over HTTP on 127.0.0.1 (or a unix socket): routes other components add
(`liquidHttp.route`), Server-Sent Events (`liquidHttp.publish`, `GET /events`, replay with `Last-Event-ID`),
scoped tokens (`read`, `post`, `trial`, `admin`; default deny), and the commands the CLI lists (`liquidCommands`).
A swap hands the server and its open event streams to the next version.

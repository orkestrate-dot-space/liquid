# Security

Liquid is a **v0.1.0 Developer Preview**. Know these boundaries before deploying or granting agent access:

- **In-process components are trusted code.** A component loaded into the core has full OS access regardless of what it declares in `inject`. Run untrusted code in a sandboxed process (`@liquid/sandbox` / `@liquid/trials`).
- **Trials isolate the live system until promotion, not after.** A hostile candidate running inside a trial can fake its own score or reported state, and once promoted it runs in-process with full access. Review candidates before promoting them.
- **Scoped tokens limit HTTP only.** The Unix control socket (`core.sock`) is unauthenticated owner-level access, protected by the data directory's `0700` permissions and sandbox mounts.
- **No TLS or multi-user auth.** `@liquid/http` binds to loopback (`127.0.0.1`) or a Unix socket by default.

## Reporting a vulnerability

Please email **support@orkestrate.space** with a description and reproduction steps instead of opening a public issue.

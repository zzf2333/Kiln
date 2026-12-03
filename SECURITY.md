# Security Policy

## Supported Versions

Kiln is currently in pre-`0.1.0` development. Security fixes are applied directly to `main` and shipped in the next pre-release tag:

| Version / Branch   | Supported |
| :----------------- | :-------- |
| `main` / `v0.0.10` | Yes       |
| `< 0.0.10`         | No        |

---

## Reporting a Vulnerability

**Please do NOT open a public GitHub Issue for suspected security vulnerabilities.**

Instead, report vulnerabilities privately via GitHub's Private Vulnerability Reporting flow:

- **Preferred**: Open a private draft advisory at [GitHub Security Advisories](https://github.com/zzf2333/Kiln/security/advisories/new).

Please include:

1. Affected file paths, endpoints, CLI commands, or platform (macOS / Linux / Windows).
2. Minimal steps or proof-of-concept to reproduce the issue.
3. Potential impact (e.g., loopback auth bypass, path traversal, privilege/permission escalation, credential leakage).

We aim to acknowledge reports within **72 hours** and coordinate remediation before public disclosure.

---

## Built-In Security Boundaries (Design Invariants)

If you are auditing Kiln, note the core security invariants enforced by design:

- **Fail-Closed Dual-Port Network Isolation**:
  - Local `127.0.0.1:4310` validates loopback `Host` (`127.0.0.1`, `localhost`, `[::1]`) and `Origin`, and rejects reverse-proxy headers (`X-Forwarded-*`, `Forwarded`, `CF-*`, `Tailscale-*`, `X-Real-IP`) with `403 remote_port_required`.
  - Remote `127.0.0.1:4311` is disabled by default; when enabled, **loopback connections are never exempted from session auth**, every API/SSE route validates `HttpOnly` `kiln_session` cookies, `devices.yaml` (`0600`) stores SHA-256 token hashes only, pairing uses URL `#pair=` fragments (never query strings), and device revocation terminates active SSE streams immediately.
  - Sensitive host endpoints (`open-tui`, `reveal-path`, `pick-directory`, `/api/remote/*`) always return `403 local_only_endpoint` on `:4311`.
- **Role-Restricted MCP & Local IPC**: `kiln-mcp` (`kiln __mcp`) runs over POSIX `0600` Unix Domain Sockets or scoped Windows Named Pipes with per-run HMAC `KILN_RUN_TOKEN` verification and a strict 7-tool role allowlist (zero merge/push/delete tools).
- **Execution Gates & Credential Hygiene**: Verification gates and script runners strip sensitive host tokens (`SSH_AUTH_SOCK`, `GH_TOKEN`, registry/cloud secrets), terminate timeouts by process tree (`SIGKILL` / `taskkill /PID <pid> /T /F`), and enforce two-phase SHA-256 staging & rollback in `host_scoped` mode.

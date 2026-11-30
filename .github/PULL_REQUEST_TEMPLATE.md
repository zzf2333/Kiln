## Summary

<!-- What does this PR change and why? Link any related issue: Closes #... -->

## Scope & Architecture Boundaries

- [ ] `apps/web` imports only `@kiln/protocol/web` (no Node modules or backend SDKs)
- [ ] Provider SDK changes stay isolated inside `packages/kernel/src/backend/`
- [ ] `packages/mcp` routes all state reads/writes through authenticated local IPC (`kilnd`)
- [ ] Documentation updated (`README.md` / `README.zh-CN.md` / `CHANGELOG.md`) if user-facing behavior changed

## Verification Run

Check the commands you ran locally after your final edit:

- [ ] `pnpm check`
- [ ] `pnpm build`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm test:socket`
- [ ] Installer/packaging syntax checks (if applicable): `sh -n scripts/install.sh && sh scripts/test-install.sh` / `ruby -c packaging/homebrew/...`

**Notes on scope or unverified environments (e.g., Windows / signed `.dmg`):**

<!-- Be explicit about what was tested and what remains unverified -->

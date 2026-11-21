# apps/desktop (Tauri v2)

```bash
pnpm --filter @cuenu/desktop test                    # vitest
pnpm --filter @cuenu/desktop typecheck
(cd apps/desktop/src-tauri && cargo check --locked)  # same as CI
(cd apps/desktop/src-tauri && cargo test --locked)
CI=true pnpm --filter @cuenu/desktop tauri build     # CI=true skips the Finder AppleScript DMG step
```

- Token, server URL and shortcut commands check on the Rust side that the caller window label is `main`.
- For dev against a local server, add `http://localhost:1420` to the server's `CORS_ORIGINS`.

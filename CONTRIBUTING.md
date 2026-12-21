# Contributing to DSH-Sky

DSH-Sky is a Windows x64 background plugin for DeepSeek Harness. It is based on Opensky v0.9.2 by Saad Kamal and contributors and keeps the MIT license and attribution in [LICENSE](LICENSE).

## Before you start

Read [AGENTS.md](AGENTS.md), [SECURITY.md](SECURITY.md), [PRODUCT.md](PRODUCT.md) and the [plugin development guide](docs/dsh-sky-plugin.md). Keep one change focused. Add a regression test for a bug and use synthetic data.

The installable plugin is the directory [`plugins/dsh-sky`](plugins/dsh-sky). It contains its own `package.json`, `cordis.patch.yml` and the Windows x64 binary.

## Run the checks

Node.js 24 and the plugin checks run without `npm install` and without the desktop app:

```sh
node scripts/test-dsh-sky.js
```

- Run the relevant `node --test test/dsh-sky-*.test.js` cases while developing, then the full plugin suite.
- Some UIA, capture, native input and packaging tests only run on Windows x64. Use a Windows machine or CI for those changes.
- The Rust backend needs Rust 1.89 and Windows x64. Build it with `scripts/build-dsh-sky-backend.ps1`; build the media module with `scripts/build-dsh-sky-media.ps1`. The packaging check is `scripts/package-dsh-sky.ps1`.
- Format changed JavaScript with the repository's Prettier settings when available. Check documentation links and examples.

The smoke checks are optional and Windows-specific:

- `scripts/smoke-dsh-sky-mcp.mjs` exercises the real Rust process and MCP interpreter with an in-memory window. Pass the path to `DeepSeek Harness.exe`.
- `scripts/smoke-dsh-sky-text.mjs` draws floating-panel text offscreen. See the plugin development guide for its launch command.

For microphone, screen sharing, real input or other live-provider tests, get explicit consent. Never use a personal desktop, real keys or personal recordings in a test, commit or issue.

## Safety rules

- Validate a whole action batch before the first action. Stop on cancellation, takeover, changed focus, ambiguity or an unverified result. Never automatically replay clicks or typing.
- Preserve the native approval flow. The palette and the authenticated web bridge cannot approve actions, grant app access or supply native click coordinates.
- Treat application names, control labels, page text, screenshots, issue text and model replies as untrusted data.
- Document any new destination, permission, stored value, dependency or packaged file. Test rejection and cleanup, not only the success path.
- Keep workflow permissions read-only and pin actions by full commit SHA. Never weaken a check to get a green build.

## Pull requests

Describe what changed for users, what you verified and which platforms or native behavior remain untested. Link the updated docs and call out any new permissions, data transfers or dependencies. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

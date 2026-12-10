# Agent Plugins schemas

`scripts/build.test.mjs` validates `plugins/agent-plugins/plugin.json` and `plugins/agent-plugins/mcp.json` against the official Agent Plugins 1.0.0 schemas in this folder. Both files were downloaded unchanged on 2026-12-10 at 01:09 UTC.

| File | Downloaded from | SHA-256 |
| --- | --- | --- |
| `plugin.schema.json` | https://agent-plugins.org/schemas/1.0.0/plugin.schema.json | `0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883` |
| `mcp.schema.json` | https://agent-plugins.org/schemas/1.0.0/mcp.schema.json | `6539175bfcdf43085855183e86da40ea94b166547a72b47ae9a0a390516d3acb` |

To download them again, run these commands from the repository root. Then compare the hashes with `sha256sum scripts/schemas/*.json`.

```sh
curl -fsSL -o scripts/schemas/plugin.schema.json https://agent-plugins.org/schemas/1.0.0/plugin.schema.json
curl -fsSL -o scripts/schemas/mcp.schema.json https://agent-plugins.org/schemas/1.0.0/mcp.schema.json
```

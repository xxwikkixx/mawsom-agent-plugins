# Mawsom agent plugins

Mawsom plans software tickets. This plugin lets your coding agent create and manage your Mawsom tickets. The agent can turn a list of issues into tickets, answer Mawsom's questions, and mark tickets ready to hand off. It acts as you, with your rights in each Mawsom project. It answers questions, presses **Good enough**, or marks a ticket ready only when you tell it to.

<!-- install:start -->
## Install

No app has passed Mawsom's install and sign-in checks yet. Until one does, you can add `https://mawsom.com/mcp` to your app as a remote MCP server.
<!-- install:end -->

## What the plugin does

The plugin adds Mawsom's address and the `mawsom` skill to your app. The skill tells your agent how to work with Mawsom tickets. The plugin runs no code on your computer.

## Disconnect or remove

To disconnect an app from your Mawsom account, open Account Security in Mawsom. Under **Connected agents**, select **Disconnect** next to the app. If the install section above lists your app, follow its uninstall step to remove the plugin. In any other app, remove the `mawsom` plugin, or the Mawsom server you added, with that app's own steps.

## Change the plugin

`scripts/build.mjs` writes the manifests, the catalogs, both copies of the skill, and this README's install section from two files, `source/mawsom.json` and `source/skill.md`. Edit those two files, never the files they generate.

1. If Mawsom's tools changed, first regenerate `contract/mawsom-server.json` with Mawsom's snapshot script.
2. Edit `source/`. If the change reaches a file under `plugins/`, raise `version` in `source/mawsom.json`.
3. Run `npm run build`. If it refuses the source, change the source as its error says, and run it again.
4. Copy `version` and `serverUrl` from `source/mawsom.json` into `VERSION` and `ADDRESS` in `scripts/build.test.mjs`.
5. Run `npm test`.
6. Run `npm run dry-run -- --require-all`.

`npm run check` fails when a generated file differs from what `npm run build` writes.

## License

MIT. See [LICENSE](LICENSE).

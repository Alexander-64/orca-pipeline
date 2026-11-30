# Agent Pipeline

The [English guide](README.md) is the default publication page. It includes installation, the first-run walkthrough, an example workflow and development instructions.

[Русский](README.ru.md) · [简体中文](README.zh-CN.md)

### Project templates with a preview

A host administrator can set `interactive: true` on a template in `~/.config/agent-pipeline/projects.json`. In **Pipeline → Project → New project**, choose the template, choose an input, and click **Preview project**. Review the host's description and click **Create project**. A change to an input revision requires a fresh preview.

The host calls the configured executable with its fixed arguments followed by one of these argument lists.

| Arguments | Expected result |
|---|---|
| `options` | JSON array of objects with string `id` and `label` fields |
| `preview <option-id>` | JSON with an opaque `revision` and a nonempty array of display `lines` |
| `create <option-id> <revision> <destination>` | Verify the revision and prepare the new directory, returning exit status zero on success |

The executable validates option IDs, resolves revisions on the host and cleans up its partial work if creation fails. Commands and credentials stay on the host. Plain templates still receive just the destination.

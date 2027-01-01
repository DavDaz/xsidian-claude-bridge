# xsidian-claude-bridge

A package for xsidian-shell that adds the Claude models, using the [Claude Code](https://code.claude.com/docs) already installed on your computer and the account you logged in to it with.

It is optional. xsidian-shell does not come with it.

## What you need

1. xsidian-shell.
2. Claude Code. Install it following its documentation, run `claude` once and type `/login`.

This package does not install Claude Code and does not ask you for a password or a key.

## Install

```bash
xsidian-shell add npm:xsidian-claude-bridge
xsidian-shell add ./xsidian-claude-bridge       # or from a folder with its source
```

xsidian-shell warns you that the package brings code and asks before saving it. Accept it only if you trust it: the code runs with all your permissions.

To remove it: `xsidian-shell remove xsidian-claude-bridge`.

## Log in

The login is the one of Claude Code. In xsidian-shell, `/login` lists **Anthropic (Claude Code)** while this package is installed: it says whether you are logged in and with what kind of account. If you are not, run `claude auth login` in another terminal, and let `/login` look again. It asks Claude Code with `claude auth status`, which calls no model. Nothing is typed in xsidian-shell nor kept by it, and your address and organization are not shown.

It needs a xsidian-shell from 2026-12-30 or later. An older one works the same, without this entry in `/login`.

## Use

Open xsidian-shell and choose a model with `/model`, or name it with `--model claude/sonnet`.

| Model | What Claude Code is asked for | Window | Longest answer |
|---|---|---|---|
| `claude/opus` | Claude Opus 5.6 | 1,000,000 tokens | 128,000 tokens |
| `claude/sonnet` | Claude Sonnet 5.6 | 1,000,000 tokens | 128,000 tokens |
| `claude/haiku` | Claude Haiku 5.5 | 1,000,000 tokens | 128,000 tokens |

Which of them you may use, and how much, depends on your account.

If `claude` is not in your `PATH`, or you want another copy of it, say where it is:

```bash
export XSIDIAN_CLAUDE_PATH=/path/to/claude
```

## What it runs and where your data goes

- It runs your `claude` program, unmodified, in the temporary folder of your system.
- What you write, the instructions of xsidian-shell and the results of its tools, **the contents of files it reads included**, go to Claude Code, which sends them to Anthropic, or to wherever your Claude Code is set up to send them.
- Claude Code gets none of its own tools. It can only ask for those of xsidian-shell, and xsidian-shell runs them with its own permissions.
- It runs without your settings, hooks, plugins, skills, `CLAUDE.md` files and MCP servers, and those of your project. A policy your company manages for Claude Code still applies.
- Claude Code is told not to save the conversation and not to send its optional traffic, such as telemetry. It may still keep its own files in your home, as it always does.
- This package never reads, stores or prints your credentials. It hands your environment to `claude`, as your terminal would. If `ANTHROPIC_API_KEY` is set in it, Claude Code may use that key, and bill it, instead of your plan.

## Limits

- Settings in `~/.claude/settings.json` are not read. If you reach Claude through Bedrock, Vertex or a key helper set up there, set it up with environment variables instead.
- After `/compact`, a change of model or of tools, or an answer that was cut, Claude Code starts over and is sent the earlier conversation as text. That request costs more than usual, as nothing of it is cached.
- When xsidian-shell needs a tool to be called, the answer is shown once it is complete and not as it is written, and it may take up to two more requests. Their tokens are added up, so the size of the conversation looks larger than it is until the next turn.
- What Claude thinks is shown as the summary Claude gives of it, not word by word. It may not think on a short request, and the effort of a profile is not passed on.
- Images are not passed on.
- Tried only on Linux.

## Your plan and Anthropic's rules

Anthropic has rules about using a subscription from other programs. They are yours to read and follow: <https://code.claude.com/docs/en/legal-and-compliance.md>. This package is not made or endorsed by Anthropic.

## Development

```bash
bun install
bun run check   # types and tests; no test starts Claude Code nor calls a model
```

`overrides` in `package.json` puts an empty package where the Agent SDK would download its own copy of Claude Code, about 310 MB, which is not used here.

## License

MIT. It is made in the way of [pi-claude-bridge](https://github.com/elidickinson/pi-claude-bridge) by Eli Dickinson, also MIT. See `LICENSE`.

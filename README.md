# pi-ssh

Run pi locally, work on files remotely over SSH.

`pi-ssh` is a pi extension that gives you a Cursor-like remote SSH workflow:

- pi runs on your local machine
- model access, API keys, and billing stay local
- `read`, `write`, `edit`, and `bash` run on a remote host via SSH

## Why

This is useful when:

- your code/checkouts live on a VM
- your model/tooling access is easier locally
- you want one local account to drive many remote workspaces

## Features

- `--ssh user@host` or `--ssh user@host:/remote/path`
- runtime switching with `/ssh user@host:/remote/path`, `/ssh status`, and `/ssh off`
- optional port: `--ssh-port 2222`; if not set, the port from `~/.ssh/config` is used (else 22)
- conflict-free `ssh_*` tools that coexist with UI extensions overriding built-in tools
- explicit `local_*` tools for local-machine access while SSH mode is active
- Remote context files: `AGENTS.md` / `CLAUDE.md` from the remote working directory are loaded into the system prompt
- Remote tool delegation for:
  - `ssh_read`
  - `ssh_write`
  - `ssh_edit`
  - `ssh_bash`
- Local tool delegation while connected:
  - `local_read`
  - `local_write`
  - `local_edit`
  - `local_bash`
- Reuses SSH multiplexing from `~/.ssh/config`, with an automatic fallback when it is not configured
- Persistent remote shell session for bash commands
  - waits for a startup handshake before the first command, avoiding shell bootstrap output leaks
  - uses your remote account's configured login shell (for example zsh)
  - environment persists across commands (for example `export TEST=123`)
  - Ctrl-C interrupts the current remote command but keeps the SSH session alive
- Remote execution for user `!` commands
- Status indicator in the pi UI when SSH mode is active
- System prompt cwd rewrite to reflect remote cwd

## Requirements

- SSH client installed locally
- Passwordless SSH auth required (keys/agent); commands use `BatchMode=yes`
- Remote host with:
  - a standard login shell (for example `zsh` or `bash`)
  - `cat`, `test`, `mkdir`, `pwd`
  - optional: `file` (for image mime detection)

## Install

### Option A: pi package (recommended)

```bash
pi install npm:pi-ssh
```

### Option B: project-local extension

```bash
mkdir -p .pi/extensions
cp /path/to/pi-ssh/index.ts .pi/extensions/pi-ssh.ts
```

Then start pi in your project and pass `--ssh`.

### Option C: global extension

```bash
mkdir -p ~/.pi/agent/extensions
cp /path/to/pi-ssh/index.ts ~/.pi/agent/extensions/pi-ssh.ts
```

## Usage

### Use remote host default cwd

```bash
pi --ssh user@my-vm
# same, explicit default
pi --ssh user@my-vm --ssh-port 22
```

If the host has a `Port` entry in `~/.ssh/config` and you don't pass
`--ssh-port`, that port is used.

### Use explicit remote workspace path

```bash
pi --ssh user@my-vm:/home/user/chromium/src
# custom port
pi --ssh user@my-vm:/home/user/chromium/src --ssh-port 2222
```

You should see a status line similar to:

```text
SSH user@my-vm:/home/user/chromium/src (port 22)
```

## Typical workflow

Start directly in remote mode:

```bash
pi --ssh user@my-vm:/home/user/project
```

Or switch an existing local session at runtime:

```text
/ssh user@my-vm:/home/user/project
/ssh status
/ssh off
```

When connected, explicit `ssh_*` and `local_*` tools activate automatically. Unprefixed local workspace tools remain disabled so the target is always visible in the tool name. Local tools use the permissions of the user running Pi and enforce that the latest user request contains the word `lokal` plus the exact absolute path. `/ssh off` closes the remote transport and restores the previous local tool set.

```text
Baca file lokal: /tmp/pi-clipboard-example.png
Edit file lokal: /home/user/project/config.py
Jalankan di lokal pada /home/user/project: git -C /home/user/project status
```

## Subagent Diagnostic Mode (`/ssh-subagent`)

Investigate a root cause on a remote server in an isolated **read-only** subagent, then validate and test the fix locally:

```text
/ssh-subagent epack-dev "cek mengapa error saat konfirm id sekian"
/ssh-subagent --continue epack-dev "lanjut cek detail model sale.order di baris error tadi"
/ssh-subagent --agent=agy epack-dev "cek error saat confirm SO"
/ssh-subagent --agent=codex epack-dev "cek traceback terakhir di odoo.log"
/ssh-subagent --agent=agy --remote 42899353@apm-erp-dev-42899353.dev.odoo.com "cek error confirm"
```

- Supported `--agent` runners: `pi` (default, uses `pi --ssh <target> --ssh-readonly --session <per-target-file> -p`), `agy`, `codex`, `kilo`, `claude`, `opencode`.
- Pass `--continue` (or `-c`) to resume the previous subagent session for the same target.
- By default, the selected agent runs locally and connects to `<target>` via SSH (no remote install required). Pass `--remote` to run the selected CLI binary directly on the remote host.
- Also registers the `ssh_subagent` tool so the local agent can invoke remote diagnostics automatically, plus `--ssh-readonly` to restrict `pi --ssh` sessions to `ssh_read` and `ssh_bash`.

## Notes

- Absolute paths are strongly recommended for the remote path.
- Paths under local `$HOME` are mapped to remote `$HOME` in SSH mode (for example `~/.config/...`).
- If `--ssh` is not set, remote tools stay inactive until `/ssh TARGET` is used; built-in/local extension tools are otherwise unchanged.
- SSH identity, ProxyJump, port, and configured multiplexing come from `~/.ssh/config`.
- If multiplexing is incomplete, pi-ssh fills only the missing values and uses `~/.ssh/pi-ssh-%C` when no `ControlPath` exists.
- In SSH mode, use `ssh_bash` for search and directory listing; local `grep`, `find`, and `ls` are disabled.
- `local_read`, `local_write`, and `local_edit` reject calls unless the latest user request says `lokal` and contains the exact absolute path.
- `local_bash` additionally requires an absolute path shared by the latest user request and shell command.
- `AGENTS.md` (preferred) or `CLAUDE.md` in the remote cwd is appended to the
  system prompt as remote project context, after any local context.
- Current version focuses on core coding tools (`read/write/edit/bash`).

## Troubleshooting

### "pi-ssh failed to connect" or exit code 255

Check the exact target outside pi:

```bash
ssh user@host 'pwd'
ssh -O check user@host
```

pi-ssh reuses the same `ControlPath` configured for normal SSH. Without one, it creates `~/.ssh/pi-ssh-%C` and shares that socket across its persistent and one-shot operations. Avoid tools that force another control socket for the same restricted host; some managed platforms reject concurrent SSH connections.

### Commands work locally but not remotely

Verify remote shell tools exist:

```bash
ssh user@host 'which cat test mkdir pwd'
```

### Slow tool calls

`ssh_bash`/`!` and most `ssh_read`/`ssh_write`/`ssh_edit` operations use a shared persistent SSH session.
Very large writes fall back to one-shot SSH streaming for reliability.

## Development

- Spec: `extension-spec.md`
- Extension entry: `index.ts`

## License

MIT

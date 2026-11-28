# pi-ssh extension spec

## Summary

`pi-ssh` makes local pi behave like "remote SSH mode" in editors:

- pi process runs on your local machine
- model/API keys stay local
- file and shell tools operate on a remote machine over SSH

This gives you the same main benefit Yoav described:

- remote code/workspace access
- local model/account usage (for example employer-funded local tooling)

## Problem statement

Current setup patterns are usually one of these:

1. Run pi on the VM
   - Pro: direct filesystem access
   - Con: model/API access on VM is harder (network policy, credentials, billing, SSO)

2. Run pi locally
   - Pro: easiest model/API access
   - Con: tools only see local filesystem

We want a third mode:

3. Run pi locally, target remote workspace over SSH
   - Pro: best of both worlds

## Goals

- Local model execution path (no reverse model tunnel in MVP)
- Remote workspace operations via SSH for core coding tools
- Minimal setup and low operational complexity
- Keep behavior close to built-in tools

## Non-goals (MVP)

- Full connection pooling and retry policy beyond one persistent shell
- Agent-side bidirectional tunnel protocol
- Remote model proxying

## Architecture options

### Option A: Tool-level SSH delegation (chosen for MVP)

Implement a pi extension that registers conflict-free remote tools and delegates operations over SSH:

- `ssh_read`
- `ssh_write`
- `ssh_edit`
- `ssh_bash`
- `local_read`
- `local_write`
- `local_edit`
- `local_bash`

Optional support included in this project for read-only tools:

- `ls`
- `find`
- `grep`

How it works:

- Register a `--ssh` flag and `/ssh` runtime command (`user@host` or `user@host:/remote/path`)
- Resolve remote cwd on startup (`pwd` if path omitted)
- Register inactive `ssh_*` tools, then activate them only after SSH connects
- Disable ambiguous unprefixed local workspace tools while SSH mode is active
- Activate explicit `local_*` tools alongside `ssh_*` tools
- Map local absolute paths to remote absolute paths
- Execute remote commands using `ssh ... bash -lc ...`
- Reuse built-in tool factories with custom operations
- Respect `~/.ssh/config` for identity, ProxyJump, port, and multiplexing
- Fill missing multiplexing settings with a per-user fallback control socket

Pros:

- Leverages official extension APIs
- Small and understandable
- Works with existing pi tool loop and rendering

Cons:

- SSH process startup overhead per tool call
- Requires command-line tooling on remote host (bash, rg/fd/file/base64 depending on operation)

### Option B: Reverse tunnel for model requests

Run pi/tooling on VM and send model requests through a local gateway tunnel.

Pros:

- Keeps remote workspace execution native
- Can avoid per-command SSH startup

Cons:

- More moving parts (proxy/gateway, auth, reconnect, secrets)
- Harder to share and maintain
- Better handled as provider/proxy infra than first extension MVP

### Option C: Full custom provider + remote tool bridge

Blend provider override and remote operations in one extension.

Pros:

- Maximum flexibility

Cons:

- Highest complexity
- Not needed for first release

## Selected design

Use Option A as the first publishable OSS cut.

### Runtime model

- pi starts locally
- if `--ssh` is set or `/ssh TARGET` is invoked, extension enters remote mode
- `ssh_bash` and user `!` commands run through one persistent remote shell session
- `ssh_read`/`ssh_write`/`ssh_edit` delegate to remote ops over SSH
- unprefixed local workspace tools are disabled to prevent ambiguous routing
- explicit `local_*` tools retain local-machine access under the Pi process user's permissions
- local tool calls require `lokal` plus an exact absolute path in the latest user request
- `/ssh status` reports the active target
- `/ssh off` disconnects and restores the previous local tool set
- without a flag or runtime command, remote tools remain inactive and local tools are unchanged

### UX behavior

- status line shows active SSH target
- startup notification confirms mode
- `!` user bash commands also execute remotely
- bash environment persists during session (for example exported vars)
- persistent shell startup completes a readiness handshake before accepting commands
- Ctrl-C interrupts current remote command while keeping SSH shell alive
- system prompt cwd line is rewritten to remote cwd

### Safety

- no credential forwarding by default beyond SSH auth
- user explicitly enables mode with `--ssh`
- remote path mapping is deterministic

## CLI contract

### Flag and command

- `--ssh user@host`
- `--ssh user@host:/remote/path`
- `/ssh user@host`
- `/ssh user@host:/remote/path`
- `/ssh status`
- `/ssh off`

If path is omitted, remote cwd is detected with `pwd`.

## Tool behavior details

### ssh_read

- remote file read and image mime check (`file --mime-type` if present)

### ssh_write

- remote mkdir support
- remote file write via SSH stdin streaming

### ssh_edit

- composed from remote read + write operations

### ssh_bash

- remote command execution with output streaming
- supports abort and timeout behavior expected by built-in bash tool

### ls/find/grep

- local helpers are disabled in SSH mode
- use `ssh_bash` with remote `rg`, `find`, or `ls`

## Error handling

- explicit errors on SSH failure
- fallback to local mode only when `--ssh` is not configured
- invalid SSH target causes startup error notification

## Packaging and publishing

Repository:

- `hjanuschka/pi-ssh`

Contents:

- `index.ts` extension entry
- `README.md` usage and troubleshooting
- `extension-spec.md` (this file)
- minimal `package.json`

## Future roadmap

1. Connection reuse (control master / mux)
2. Optional persistent remote shell channel
3. Better remote capability detection
4. Optional remote git metadata widget
5. Optional provider proxy mode for reverse model tunnel workflows

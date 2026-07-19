# oh-my-agent-platform

> 中文文档：[README.zh-CN.md](./README.zh-CN.md)

A self-hostable, multi-user platform for running **coding agents** in isolated containers. Each user gets their own persistent container; inside it, agent sessions run as short-lived runtime processes. The platform speaks to those runtimes over a thin transport bridge — it contains **no agent code**, only the plumbing.

It pairs with [oh-my-agent-core](https://github.com/77zane/oh-my-agent-core) (one of the supported runtimes) but is fully decoupled from it: the platform repo has zero agent-core source — the container image builds it from its own GitHub repo, exactly like it installs `pi` from npm.

## Platform walkthrough

The screenshots below show the platform UI and the complete Skill lifecycle: installing a Skill inside an isolated workspace, invoking it for a real task, and following the agent through to a successful result.

### 1. Install a Skill

![Install a Skill in the Agent Platform workspace](./docs/images/platform-skill-install.png)

### 2. Invoke the Skill for a real task

![Invoke the installed Skill and follow its execution](./docs/images/platform-skill-execution.png)

### 3. Complete the task

![Skill execution completes successfully](./docs/images/platform-skill-result.png)

## Architecture

Three tiers, each ignorant of the layer below's internals:

```
Web UI (React)  ──►  Driver layer (per-runtime dialect → unified interface)
       │                         zero runtime-specific code in the UI
Platform backend (Hono)  ──►  auth · one Docker container per user · wildcard proxy
       │  HTTP  ══════════════ container boundary ══════════════
Runtime Host (in-container)  ──►  passthrough bridge · process pool · SSE replay · Files API
       │  stdio (NDJSON)
Runtime processes  ──►  one per session:  agent-core  ·  pi
```

- **Driver layer** (`packages/web/src/drivers`) normalizes each runtime's dialect (events, history, config) into one `RuntimeDriver` interface + `DriverEvent` union, so the chat UI is runtime-agnostic. Adding a runtime = one new driver file; the UI does not change.
- **Runtime Host** (`packages/runtime-host`) runs inside the container and exposes a passthrough bridge (`/bridge/proc/:key/{ensure,call,events}`) that turns runtime stdio into HTTP+SSE, plus a Files API for the volume. It is built into the container image, not run on the host.
- **Runtimes** are spawned one process per session. Currently `agent-core` and `pi`.

Three-level information model: **Runtime → Workspace → Session**. A workspace binds a runtime type and holds shared model credentials; its sessions inherit them.

## Monorepo layout

```
packages/
├── web/           React UI + driver layer (drivers/{pi,agent-core}.ts, shared.ts)
├── api/           Hono backend: auth, Docker lifecycle, wildcard proxy, console registry
├── client/        typed platform SDK
└── runtime-host/  in-container Host + passthrough bridge + Files API + Dockerfile
    └── docs/      runtime contract, consumption guide, command-channel design
```

## Quick start

```bash
npm install

# Build the container image (clones agent-core from GitHub, installs pi from npm)
npm run image                       # docker build ... -t agent-core:dev packages/runtime-host

npm run dev                         # starts web (5173) + api
# API port is configurable; if 4000 is taken:  PORT=4100 API_PORT=4100 npm run dev
```

Open http://127.0.0.1:5173 , register, pick a runtime → create a Workspace → create a Session → click the gear to set the model (baseURL / apiKey / model, per workspace) → chat.

Requirements: Node 20+, Docker (Desktop) running.

## Common commands

```bash
npm run check          # typecheck all workspaces
npm run image          # (re)build the runtime container image
npm run test:e2e       # Playwright end-to-end
docker ps              # user runtime containers
```

## License

[MIT](./LICENSE)

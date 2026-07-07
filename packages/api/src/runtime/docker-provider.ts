import Docker from 'dockerode'
import type { UserRuntimeInfo, UserRuntimeProvider, UserRuntimeState } from './types.js'

interface DockerUserRuntimeProviderOptions {
  image: string
  runtimePort: number
  networkName: string
  memoryBytes?: number
  nanoCpus?: number
  pidsLimit?: number
}

const MANAGED_LABEL = 'oh-my-agent-platform.managed'
const USER_LABEL = 'oh-my-agent-platform.userId'

export class DockerUserRuntimeProvider implements UserRuntimeProvider {
  private readonly docker = new Docker()
  private readonly image: string
  private readonly runtimePort: number
  private readonly networkName: string
  private readonly memoryBytes: number
  private readonly nanoCpus: number
  private readonly pidsLimit: number
  private readonly startPromises = new Map<string, Promise<UserRuntimeInfo>>()

  constructor(options: DockerUserRuntimeProviderOptions) {
    this.image = options.image
    this.runtimePort = options.runtimePort
    this.networkName = options.networkName
    this.memoryBytes = options.memoryBytes ?? 1024 * 1024 * 1024
    this.nanoCpus = options.nanoCpus ?? 1_000_000_000
    this.pidsLimit = options.pidsLimit ?? 512
  }

  async ensure(userId: string): Promise<UserRuntimeInfo> {
    const info = await this.status(userId)
    if (info.status === 'running') return info
    return this.start(userId)
  }

  async start(userId: string): Promise<UserRuntimeInfo> {
    const currentStart = this.startPromises.get(userId)
    if (currentStart) return currentStart

    const nextStart = this.startNow(userId).finally(() => {
      this.startPromises.delete(userId)
    })
    this.startPromises.set(userId, nextStart)
    return nextStart
  }

  private async startNow(userId: string): Promise<UserRuntimeInfo> {
    await this.ensureNetwork()
    await this.ensureVolume(userId)

    let container = this.getContainer(userId)
    let info = await this.inspectContainer(container)

    if (info && await this.isContainerImageStale(info)) {
      if (info.State?.Running) {
        await container.stop({ t: 10 })
      }
      await container.remove()
      container = this.getContainer(userId)
      info = null
    }

    if (!info) {
      container = await this.createContainerSafely(userId)
      info = await this.inspectContainer(container)
    }

    if (!info?.State?.Running) {
      await container.start()
    }

    return this.waitForHealthy(userId)
  }

  async stop(userId: string): Promise<UserRuntimeInfo> {
    const container = this.getContainer(userId)
    const info = await this.inspectContainer(container)

    if (info?.State?.Running) {
      await container.stop({ t: 10 })
    }

    return this.status(userId)
  }

  async restart(userId: string): Promise<UserRuntimeInfo> {
    const current = await this.status(userId)
    if (current.status !== 'missing') {
      await this.stop(userId)
    }
    return this.start(userId)
  }

  async status(userId: string): Promise<UserRuntimeInfo> {
    const names = this.names(userId)
    const container = this.getContainer(userId)
    const info = await this.inspectContainer(container)

    if (!info) {
      return {
        userId,
        containerName: names.containerName,
        volumeName: names.volumeName,
        image: this.image,
        status: 'missing',
      }
    }

    return {
      userId,
      containerName: names.containerName,
      volumeName: names.volumeName,
      image: this.image,
      status: this.stateFromInspect(info),
      endpoint: this.endpointFromInspect(info),
      message: info.State?.Error || undefined,
      createdAt: info.Created,
      startedAt: info.State?.StartedAt,
    }
  }

  async delete(userId: string): Promise<void> {
    const container = this.getContainer(userId)
    const info = await this.inspectContainer(container)
    if (!info) return
    if (info.State?.Running) {
      await container.stop({ t: 10 })
    }
    await container.remove()
  }

  private names(userId: string) {
    const safe = safeDockerName(userId)
    return {
      safeUserId: safe,
      containerName: `agent-core-${safe}`,
      volumeName: `agent-core-${safe}-data`,
    }
  }

  private getContainer(userId: string) {
    return this.docker.getContainer(this.names(userId).containerName)
  }

  private async inspectContainer(container: Docker.Container): Promise<Docker.ContainerInspectInfo | null> {
    try {
      return await container.inspect()
    } catch (error: any) {
      if (error?.statusCode === 404) return null
      throw error
    }
  }

  private async ensureNetwork(): Promise<void> {
    const network = this.docker.getNetwork(this.networkName)
    try {
      await network.inspect()
      return
    } catch (error: any) {
      if (error?.statusCode !== 404) throw error
    }

    await this.docker.createNetwork({
      Name: this.networkName,
      Driver: 'bridge',
      Labels: { [MANAGED_LABEL]: 'true' },
    })
  }

  private async ensureVolume(userId: string): Promise<void> {
    const { volumeName } = this.names(userId)
    const volume = this.docker.getVolume(volumeName)
    try {
      await volume.inspect()
      return
    } catch (error: any) {
      if (error?.statusCode !== 404) throw error
    }

    await this.docker.createVolume({
      Name: volumeName,
      Labels: {
        [MANAGED_LABEL]: 'true',
        [USER_LABEL]: userId,
      },
    })
  }

  private async createContainer(userId: string): Promise<Docker.Container> {
    const { containerName, volumeName } = this.names(userId)
    const portKey = `${this.runtimePort}/tcp`

    return this.docker.createContainer({
      name: containerName,
      Image: this.image,
      Env: [
        `AGENT_PLATFORM_USER_ID=${userId}`,
        'USER_RUNTIME_ROOT=/home/agent',
        `USER_RUNTIME_PORT=${this.runtimePort}`,
      ],
      Labels: {
        [MANAGED_LABEL]: 'true',
        [USER_LABEL]: userId,
      },
      ExposedPorts: {
        [portKey]: {},
      },
      WorkingDir: '/home/agent',
      HostConfig: {
        Binds: [`${volumeName}:/home/agent`],
        NetworkMode: this.networkName,
        PortBindings: {
          [portKey]: [{ HostIp: '127.0.0.1', HostPort: '' }],
        },
        Memory: this.memoryBytes,
        NanoCpus: this.nanoCpus,
        PidsLimit: this.pidsLimit,
        AutoRemove: false,
      },
    })
  }

  private async createContainerSafely(userId: string): Promise<Docker.Container> {
    try {
      return await this.createContainer(userId)
    } catch (error: any) {
      if (error?.statusCode !== 409) throw error
      const container = this.getContainer(userId)
      const info = await this.inspectContainer(container)
      if (!info) throw error
      return container
    }
  }

  private async isContainerImageStale(info: Docker.ContainerInspectInfo): Promise<boolean> {
    try {
      const image = await this.docker.getImage(this.image).inspect()
      return Boolean(image.Id && info.Image && image.Id !== info.Image)
    } catch (error: any) {
      if (error?.statusCode === 404) return false
      throw error
    }
  }

  private stateFromInspect(info: Docker.ContainerInspectInfo): UserRuntimeState {
    if (info.State?.Running) return 'running'
    if (info.State?.Status === 'created' || info.State?.Status === 'restarting') return 'starting'
    if (info.State?.Error) return 'error'
    return 'stopped'
  }

  private endpointFromInspect(info: Docker.ContainerInspectInfo): string | undefined {
    const portKey = `${this.runtimePort}/tcp`
    const binding = info.NetworkSettings?.Ports?.[portKey]?.[0]
    if (!binding?.HostPort) return undefined
    const host = binding.HostIp && binding.HostIp !== '0.0.0.0' ? binding.HostIp : '127.0.0.1'
    return `http://${host}:${binding.HostPort}`
  }

  private async waitForHealthy(userId: string): Promise<UserRuntimeInfo> {
    const deadline = Date.now() + 30_000
    let last: UserRuntimeInfo = await this.status(userId)

    while (Date.now() < deadline) {
      last = await this.status(userId)
      if (last.endpoint) {
        try {
          const response = await fetch(`${last.endpoint}/health`, {
            signal: AbortSignal.timeout(1000),
          })
          if (response.ok) return this.status(userId)
        } catch {
          // Container started before its HTTP server was ready.
        }
      }
      await delay(500)
    }

    return {
      ...last,
      status: last.status === 'running' ? 'error' : last.status,
      message: 'User Runtime did not become healthy within 30s',
    }
  }
}

function safeDockerName(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'user'
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export { DockerUserRuntimeProvider as DockerRuntimeProvider }

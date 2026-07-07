import type { UserRuntimeProvider } from '../runtime/types.js'

export interface RuntimeFileEntry {
  name: string
  type: 'file' | 'directory'
  size: number
  modifiedAt: number
}

export interface RuntimeFileList {
  path: string
  items: RuntimeFileEntry[]
}

export interface RuntimeFileUpload {
  path?: string
  name: string
  contentBase64: string
}

export class UserRuntimeFileClient {
  constructor(private readonly userRuntimeProvider: UserRuntimeProvider) {}

  async list(userId: string, path = ''): Promise<RuntimeFileList> {
    assertVisiblePath(path)
    const payload = await this.runtimeJson<RuntimeFileList>(userId, `/files${searchPath(path)}`)
    return sanitizeFileList(payload)
  }

  async createFolder(userId: string, path: string): Promise<RuntimeFileEntry> {
    assertVisiblePath(path)
    return this.runtimeJson<RuntimeFileEntry>(userId, '/files/folder', {
      method: 'POST',
      body: { path },
    })
  }

  async upload(userId: string, input: RuntimeFileUpload): Promise<RuntimeFileEntry> {
    assertVisiblePath(input.path ?? '')
    assertVisiblePath(joinPath(input.path ?? '', input.name))
    return this.runtimeJson<RuntimeFileEntry>(userId, '/files/upload', {
      method: 'POST',
      body: input,
    })
  }

  async rename(userId: string, path: string, name: string): Promise<RuntimeFileEntry> {
    assertVisiblePath(path)
    assertVisiblePath(joinPath(parentPath(path), name))
    return this.runtimeJson<RuntimeFileEntry>(userId, '/files/rename', {
      method: 'PUT',
      body: { path, name },
    })
  }

  async remove(userId: string, path: string): Promise<{ deleted: boolean }> {
    assertVisiblePath(path)
    if (!path.trim()) {
      throw new Error('Cannot delete the user runtime root.')
    }
    return this.runtimeJson<{ deleted: boolean }>(userId, `/files${searchPath(path)}`, {
      method: 'DELETE',
    })
  }

  async download(userId: string, path: string): Promise<Response> {
    assertVisiblePath(path)
    if (!path.trim()) {
      throw new Error('File path is required.')
    }
    return this.runtimeRequest(userId, `/files/download${searchPath(path)}`)
  }

  private async runtimeJson<T>(
    userId: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const response = await this.runtimeRequest(userId, path, options)
    const payload = await response.json().catch(() => undefined)
    if (!response.ok) {
      const message = payload?.error?.message || `File request failed: ${response.status}`
      throw new Error(message)
    }
    return payload as T
  }

  private async runtimeRequest(
    userId: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<Response> {
    const runtime = await this.userRuntimeProvider.ensure(userId)
    if (!runtime.endpoint) {
      throw new Error('User Runtime endpoint is not available.')
    }

    const headers: Record<string, string> = {}
    let body: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }

    return fetch(`${runtime.endpoint.replace(/\/$/, '')}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(5000),
    })
  }
}

function sanitizeFileList(list: RuntimeFileList): RuntimeFileList {
  return {
    path: list.path || '',
    items: (list.items || []).filter((item) => item.name !== '.runtime'),
  }
}

function searchPath(path: string): string {
  const search = new URLSearchParams()
  const normalized = normalizePath(path)
  if (normalized) search.set('path', normalized)
  const suffix = search.toString()
  return suffix ? `?${suffix}` : ''
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function joinPath(base: string, name: string): string {
  return [normalizePath(base), normalizePath(name)].filter(Boolean).join('/')
}

function parentPath(path: string): string {
  const parts = normalizePath(path).split('/').filter(Boolean)
  parts.pop()
  return parts.join('/')
}

function assertVisiblePath(path: string): void {
  const normalized = normalizePath(path)
  if (normalized === '.runtime' || normalized.startsWith('.runtime/')) {
    throw new Error('Platform runtime metadata is not exposed in the file manager.')
  }
}

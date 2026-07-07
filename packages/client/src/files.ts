import type { Transport } from './transport.js'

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

export class RuntimeFilesClient {
  constructor(private readonly transport: Transport) {}

  async list(path = ''): Promise<RuntimeFileList> {
    const payload = await this.transport.get<RuntimeFileList>(`/api/runtime/files${fileSearch(path)}`)
    // .runtime 是 Host 私有状态，不在文件管理器中展示（后端另有写路径防护）
    return { path: payload.path || '', items: (payload.items || []).filter((item) => item.name !== '.runtime') }
  }

  createFolder(path: string): Promise<RuntimeFileEntry> {
    return this.transport.post('/api/runtime/files/folder', { path })
  }

  upload(input: RuntimeFileUpload): Promise<RuntimeFileEntry> {
    return this.transport.post('/api/runtime/files/upload', input)
  }

  rename(path: string, name: string): Promise<RuntimeFileEntry> {
    return this.transport.put('/api/runtime/files/rename', { path, name })
  }

  remove(path: string): Promise<{ deleted: boolean }> {
    return this.transport.delete(`/api/runtime/files${fileSearch(path)}`)
  }

  async download(path: string): Promise<Response> {
    const response = await this.transport.raw(`/api/runtime/files/download${fileSearch(path)}`)
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined)
      throw new Error(payload?.error?.message || `File download failed: ${response.status}`)
    }
    return response
  }
}

function fileSearch(path: string): string {
  const search = new URLSearchParams()
  if (path) search.set('path', path)
  const suffix = search.toString()
  return suffix ? `?${suffix}` : ''
}

export interface Transport {
  get<T>(path: string): Promise<T>
  post<T>(path: string, body?: unknown): Promise<T>
  put<T>(path: string, body?: unknown): Promise<T>
  delete<T>(path: string): Promise<T>
  raw(path: string, options?: RawRequestOptions): Promise<Response>
}

export interface RawRequestOptions {
  method?: string
  body?: unknown
  headers?: Record<string, string>
}

import { useEffect, useMemo, useRef, useState } from 'react'
import type * as React from 'react'
import {
  ChevronDown,
  ChevronRight,
  Download,
  File,
  FileUp,
  Folder,
  FolderOpen,
  FolderPlus,
  Home,
  Loader2,
  LogOut,
  Pencil,
  RefreshCw,
  Trash2,
  UserRound,
  type LucideIcon,
} from 'lucide-react'
import { Tree as ArboristTree, type NodeApi, type NodeRendererProps } from 'react-arborist'
import { createAgentPlatformClient, type CurrentUser, type RuntimeFileEntry } from '@oh-my-agent-platform/client'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { ConsoleSection, ConsoleView } from './Console.js'
import type { ConsoleSession } from '../drivers/index.js'

const client = createAgentPlatformClient()
const fileRootId = 'file:/'

type AuthMode = 'sign-in' | 'sign-up'

export function App() {
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null)
  const [authMode, setAuthMode] = useState<AuthMode>('sign-in')
  const [authLoading, setAuthLoading] = useState(true)
  const [authBusy, setAuthBusy] = useState(false)
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authName, setAuthName] = useState('')
  const [authError, setAuthError] = useState<string | null>(null)

  /** 直驱：选中的会话（中栏渲染其聊天视图）；reload 计数用于刷新左侧三层树 */
  const [consoleSession, setConsoleSession] = useState<ConsoleSession | null>(null)
  const [consoleReload, setConsoleReload] = useState(0)

  const [fileTree, setFileTree] = useState<FileTreeNode[]>(() => [createFileRootNode()])
  const [loadedFilePaths, setLoadedFilePaths] = useState<Set<string>>(() => new Set())
  const [currentDirectoryPath, setCurrentDirectoryPath] = useState('')
  const [selectedFilePath, setSelectedFilePath] = useState('')
  const [fileLoading, setFileLoading] = useState(false)
  const [fileBusy, setFileBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)

  const selectedFileNode = useMemo(
    () => findFileNode(fileTree, fileNodeId(selectedFilePath)),
    [fileTree, selectedFilePath],
  )

  async function loadCurrentUser() {
    setAuthLoading(true)
    setAuthError(null)
    try {
      setCurrentUser(await client.me())
    } catch {
      setCurrentUser(null)
    } finally {
      setAuthLoading(false)
    }
  }

  async function submitAuth(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAuthBusy(true)
    setAuthError(null)
    try {
      if (authMode === 'sign-up') {
        await client.auth.signUp({
          email: authEmail.trim(),
          password: authPassword,
          name: authName.trim() || authEmail.trim(),
        })
      } else {
        await client.auth.signIn({
          email: authEmail.trim(),
          password: authPassword,
        })
      }
      await loadCurrentUser()
    } catch (err) {
      setAuthError(errorMessage(err))
    } finally {
      setAuthBusy(false)
    }
  }

  async function signOut() {
    setAuthBusy(true)
    setError(null)
    try {
      await client.auth.signOut()
      resetWorkspaceState()
      setCurrentUser(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setAuthBusy(false)
    }
  }

  /** 退登时清空视图状态（直驱会话由 ConsoleSection 自身按登录态刷新） */
  function resetWorkspaceState() {
    setConsoleSession(null)
    setFileTree([createFileRootNode()])
    setLoadedFilePaths(new Set())
    setCurrentDirectoryPath('')
    setSelectedFilePath('')
    setNotice(null)
  }

  async function loadDirectory(path = '', options: { force?: boolean; select?: boolean } = {}) {
    const normalizedPath = normalizePath(path)
    if (!options.force && loadedFilePaths.has(normalizedPath)) {
      if (options.select !== false) {
        setCurrentDirectoryPath(normalizedPath)
        setSelectedFilePath(normalizedPath)
      }
      return
    }

    setFileLoading(true)
    setError(null)
    try {
      const list = await client.files.list(normalizedPath)
      const nextPath = normalizePath(list.path)
      const children = list.items
        .map((entry) => runtimeEntryToFileNode(nextPath, entry))
        .sort(compareFileNodes)

      setFileTree((current) => upsertFileChildren(current, nextPath, children))
      setLoadedFilePaths((current) => new Set(current).add(nextPath))
      if (options.select !== false) {
        setCurrentDirectoryPath(nextPath)
        setSelectedFilePath(nextPath)
      }
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileLoading(false)
    }
  }

  async function revealDirectory(path = '', options: { forceLeaf?: boolean; select?: boolean } = {}) {
    const parts = pathParts(path)
    // 根目录本身也可能是 leaf（path=''）：不带 force 会命中 loadedFilePaths 缓存，
    // 导致根目录下的上传/新建/刷新永远不重新拉列表
    const rootIsLeaf = parts.length === 0
    await loadDirectory('', {
      force: rootIsLeaf && options.forceLeaf,
      select: rootIsLeaf && options.select !== false,
    })

    let currentPath = ''
    for (const [index, part] of parts.entries()) {
      currentPath = joinPath(currentPath, part)
      const isLeaf = index === parts.length - 1
      await loadDirectory(currentPath, {
        force: isLeaf && options.forceLeaf,
        select: isLeaf && options.select !== false,
      })
    }
  }

  async function refreshCurrentDirectory() {
    await revealDirectory(currentDirectoryPath, { forceLeaf: true })
  }

  async function activateFileNode(node: NodeApi<FileTreeNode>) {
    const data = node.data
    setSelectedFilePath(data.path)
    if (data.type !== 'directory') {
      setCurrentDirectoryPath(parentPath(data.path))
      return
    }

    if (!node.isOpen) node.open()
    await revealDirectory(data.path)
  }

  async function loadFileNodeById(id: string) {
    const data = findFileNode(fileTree, id)
    if (data?.type === 'directory') {
      await revealDirectory(data.path, { select: false })
    }
  }

  async function createFolderInCurrentSpace() {
    const parent = selectedFileNode?.type === 'directory' ? selectedFileNode.path : currentDirectoryPath
    const name = window.prompt('新文件夹名称')
    if (!name?.trim()) return

    setFileBusy(true)
    setError(null)
    try {
      const createdPath = joinPath(parent, name.trim())
      await client.files.createFolder(createdPath)
      await revealDirectory(parent, { forceLeaf: true, select: false })
      setSelectedFilePath(createdPath)
      setCurrentDirectoryPath(parent)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileBusy(false)
    }
  }

  function openUploadPicker() {
    uploadInputRef.current?.click()
  }

  async function uploadFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    const parent = selectedFileNode?.type === 'directory' ? selectedFileNode.path : currentDirectoryPath
    setFileBusy(true)
    setError(null)
    try {
      await client.files.upload({
        path: parent,
        name: file.name,
        contentBase64: await fileToBase64(file),
      })
      await revealDirectory(parent, { forceLeaf: true, select: false })
      setCurrentDirectoryPath(parent)
      setSelectedFilePath(joinPath(parent, file.name))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileBusy(false)
    }
  }

  async function renameSelectedFileNode() {
    if (!selectedFileNode || selectedFileNode.path === '') return
    const name = window.prompt('新的名称', selectedFileNode.name)
    if (!name?.trim() || name.trim() === selectedFileNode.name) return

    const parent = parentPath(selectedFileNode.path)
    setFileBusy(true)
    setError(null)
    try {
      await client.files.rename(selectedFileNode.path, name.trim())
      await revealDirectory(parent, { forceLeaf: true, select: false })
      setCurrentDirectoryPath(parent)
      setSelectedFilePath(joinPath(parent, name.trim()))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileBusy(false)
    }
  }

  async function deleteSelectedFileNode() {
    if (!selectedFileNode || selectedFileNode.path === '') return
    if (!window.confirm(`确认删除 ${selectedFileNode.name}？`)) return

    const parent = parentPath(selectedFileNode.path)
    setFileBusy(true)
    setError(null)
    try {
      await client.files.remove(selectedFileNode.path)
      await revealDirectory(parent, { forceLeaf: true, select: true })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileBusy(false)
    }
  }

  async function downloadSelectedFileNode() {
    if (!selectedFileNode || selectedFileNode.type === 'directory') return

    setFileBusy(true)
    setError(null)
    try {
      const response = await client.files.download(selectedFileNode.path)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = selectedFileNode.name
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setFileBusy(false)
    }
  }

  useEffect(() => {
    void loadCurrentUser()
  }, [])

  useEffect(() => {
    if (!currentUser) return
    void revealDirectory()
  }, [currentUser?.userId])

  if (authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <Loader2 className="mr-2 size-4 animate-spin" aria-hidden={true} />
        正在检查登录状态
      </div>
    )
  }

  if (!currentUser) {
    return (
      <AuthScreen
        authBusy={authBusy}
        authEmail={authEmail}
        authError={authError}
        authMode={authMode}
        authName={authName}
        authPassword={authPassword}
        onAuthEmailChange={setAuthEmail}
        onAuthModeChange={setAuthMode}
        onAuthNameChange={setAuthName}
        onAuthPasswordChange={setAuthPassword}
        onSubmit={submitAuth}
      />
    )
  }

  return (
    <main className="grid h-screen grid-cols-1 overflow-hidden bg-background text-foreground lg:grid-cols-[320px_minmax(420px,1fr)_400px]">
      <aside className="flex min-h-0 flex-col border-r bg-sidebar text-sidebar-foreground">
        <div className="flex h-14 shrink-0 items-center justify-between border-b border-sidebar-accent px-4">
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold">Agent Platform</h1>
            <p className="truncate text-xs text-sidebar-muted">{currentUser.email ?? currentUser.userId}</p>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="icon"
              variant="ghost"
              className="text-sidebar-muted"
              onClick={() => setConsoleReload((n) => n + 1)}
              title="刷新"
            >
              <RefreshCw className="size-4" aria-hidden={true} />
            </Button>
            <Button
              size="icon"
              variant="ghost"
              className="text-sidebar-muted"
              onClick={() => signOut()}
              disabled={authBusy}
              title="退出登录"
            >
              <LogOut className="size-4" aria-hidden={true} />
            </Button>
          </div>
        </div>

        <ConsoleSection
          selectedSessionId={consoleSession?.id ?? null}
          onSelectSession={setConsoleSession}
          reloadKey={consoleReload}
        />

        <div className="border-t border-sidebar-accent px-3 py-2 text-xs text-sidebar-muted">
          每个登录用户对应一个独立的 User Runtime。
        </div>
      </aside>

      {consoleSession ? (
        <ConsoleView key={consoleSession.id} session={consoleSession} />
      ) : (
      <section className="flex min-h-0 min-w-0 flex-col items-center justify-center gap-2 text-center text-muted-foreground">
        <p className="text-sm">在左侧选择或新建一个会话</p>
        <p className="text-xs">直接输入与模型对话；斜杠命令执行原生指令</p>
      </section>
      )}

      <FileExplorer
        currentDirectoryPath={currentDirectoryPath}
        fileBusy={fileBusy}
        fileLoading={fileLoading}
        fileTree={fileTree}
        selectedFileNode={selectedFileNode}
        selectedFilePath={selectedFilePath}
        uploadInputRef={uploadInputRef}
        onActivateFileNode={activateFileNode}
        onCreateFolder={createFolderInCurrentSpace}
        onDeleteSelected={deleteSelectedFileNode}
        onDownloadSelected={downloadSelectedFileNode}
        onLoadFileNode={loadFileNodeById}
        onRefreshCurrentDirectory={refreshCurrentDirectory}
        onRenameSelected={renameSelectedFileNode}
        onRevealDirectory={(path) => revealDirectory(path)}
        onUploadFile={uploadFile}
        onUploadPick={openUploadPicker}
      />

      {error || notice ? (
        <button
          type="button"
          className="fixed bottom-4 left-1/2 z-50 w-full max-w-md -translate-x-1/2 px-4 text-left"
          onClick={() => {
            setError(null)
            setNotice(null)
          }}
        >
          <Alert className={cn('shadow-lg', error ? 'border-destructive/40 bg-destructive/10 text-destructive' : 'border-primary/30 bg-primary/10 text-primary')}>
            <AlertTitle>{error ? '出错了' : '提示'}</AlertTitle>
            <AlertDescription>{error ?? notice}</AlertDescription>
          </Alert>
        </button>
      ) : null}
    </main>
  )
}

interface AuthScreenProps {
  authBusy: boolean
  authEmail: string
  authError: string | null
  authMode: AuthMode
  authName: string
  authPassword: string
  onAuthEmailChange: (value: string) => void
  onAuthModeChange: (value: AuthMode) => void
  onAuthNameChange: (value: string) => void
  onAuthPasswordChange: (value: string) => void
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void
}

function AuthScreen({
  authBusy,
  authEmail,
  authError,
  authMode,
  authName,
  authPassword,
  onAuthEmailChange,
  onAuthModeChange,
  onAuthNameChange,
  onAuthPasswordChange,
  onSubmit,
}: AuthScreenProps) {
  const isSignUp = authMode === 'sign-up'

  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-4 py-8 text-foreground">
      <section className="w-full max-w-sm rounded-lg border bg-card p-6 shadow-sm">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-md bg-primary/10 text-primary">
            <UserRound className="size-5" aria-hidden={true} />
          </div>
          <div>
            <h1 className="text-base font-semibold">Agent Platform</h1>
            <p className="text-sm text-muted-foreground">{isSignUp ? '创建账号' : '登录账号'}</p>
          </div>
        </div>

        <form className="grid gap-3" onSubmit={onSubmit}>
          {isSignUp ? (
            <label className="grid gap-1.5 text-sm">
              昵称
              <input
                className="h-9 rounded-md border bg-background px-3 outline-none focus:ring-2 focus:ring-ring"
                value={authName}
                onChange={(event) => onAuthNameChange(event.target.value)}
                placeholder="你的名字"
              />
            </label>
          ) : null}

          <label className="grid gap-1.5 text-sm">
            邮箱
            <input
              className="h-9 rounded-md border bg-background px-3 outline-none focus:ring-2 focus:ring-ring"
              type="email"
              value={authEmail}
              onChange={(event) => onAuthEmailChange(event.target.value)}
              placeholder="name@example.com"
              required={true}
            />
          </label>

          <label className="grid gap-1.5 text-sm">
            密码
            <input
              className="h-9 rounded-md border bg-background px-3 outline-none focus:ring-2 focus:ring-ring"
              type="password"
              value={authPassword}
              onChange={(event) => onAuthPasswordChange(event.target.value)}
              placeholder="至少 8 位"
              required={true}
            />
          </label>

          {authError ? (
            <Alert>
              <AlertTitle>认证失败</AlertTitle>
              <AlertDescription>{authError}</AlertDescription>
            </Alert>
          ) : null}

          <Button type="submit" disabled={authBusy || !authEmail.trim() || authPassword.length < 8}>
            {authBusy ? <Loader2 className="size-4 animate-spin" aria-hidden={true} /> : null}
            {isSignUp ? '注册并进入' : '登录'}
          </Button>
        </form>

        <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
          <span>{isSignUp ? '已有账号' : '还没有账号'}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onAuthModeChange(isSignUp ? 'sign-in' : 'sign-up')}
          >
            {isSignUp ? '去登录' : '去注册'}
          </Button>
        </div>
      </section>
    </main>
  )
}

interface FileExplorerProps {
  currentDirectoryPath: string
  fileBusy: boolean
  fileLoading: boolean
  fileTree: FileTreeNode[]
  selectedFileNode: FileTreeNode | null
  selectedFilePath: string
  uploadInputRef: React.RefObject<HTMLInputElement | null>
  onActivateFileNode: (node: NodeApi<FileTreeNode>) => void
  onCreateFolder: () => void
  onDeleteSelected: () => void
  onDownloadSelected: () => void
  onLoadFileNode: (id: string) => void
  onRefreshCurrentDirectory: () => void
  onRenameSelected: () => void
  onRevealDirectory: (path: string) => void
  onUploadFile: (event: React.ChangeEvent<HTMLInputElement>) => void
  onUploadPick: () => void
}

function FileExplorer({
  currentDirectoryPath,
  fileBusy,
  fileLoading,
  fileTree,
  selectedFileNode,
  selectedFilePath,
  uploadInputRef,
  onActivateFileNode,
  onCreateFolder,
  onDeleteSelected,
  onDownloadSelected,
  onLoadFileNode,
  onRefreshCurrentDirectory,
  onRenameSelected,
  onRevealDirectory,
  onUploadFile,
  onUploadPick,
}: FileExplorerProps) {
  const treeSize = useElementSize<HTMLDivElement>()
  const width = Math.max(treeSize.size.width, 300)
  const height = Math.max(treeSize.size.height, 260)
  const hasSelectedNonRoot = Boolean(selectedFileNode && selectedFileNode.path !== '')
  const selectedIsFile = selectedFileNode?.type === 'file'

  return (
    <aside className="flex min-h-0 flex-col border-l bg-card">
      <div className="flex h-14 shrink-0 items-center justify-between border-b px-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">文件空间</h2>
          <p className="truncate text-xs text-muted-foreground">{displayPath(currentDirectoryPath)}</p>
        </div>
        <div className="flex items-center gap-1">
          <Button size="icon" variant="ghost" onClick={onCreateFolder} disabled={fileBusy} title="新建文件夹">
            <FolderPlus className="size-4" aria-hidden={true} />
          </Button>
          <Button size="icon" variant="ghost" onClick={onUploadPick} disabled={fileBusy} title="上传文件">
            <FileUp className="size-4" aria-hidden={true} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={onDownloadSelected}
            disabled={fileBusy || !selectedIsFile}
            title="下载文件"
          >
            <Download className="size-4" aria-hidden={true} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={onRenameSelected}
            disabled={fileBusy || !hasSelectedNonRoot}
            title="重命名"
          >
            <Pencil className="size-4" aria-hidden={true} />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            onClick={onDeleteSelected}
            disabled={fileBusy || !hasSelectedNonRoot}
            title="删除"
          >
            <Trash2 className="size-4" aria-hidden={true} />
          </Button>
          <Button size="icon" variant="ghost" onClick={onRefreshCurrentDirectory} title="刷新文件">
            <RefreshCw className={cn('size-4', (fileLoading || fileBusy) && 'animate-spin')} aria-hidden={true} />
          </Button>
        </div>
        <input ref={uploadInputRef} className="hidden" type="file" onChange={onUploadFile} />
      </div>

      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-3 py-2">
        <PathButton label="根目录" icon={Home} onClick={() => onRevealDirectory('')} />
        {pathParts(currentDirectoryPath).map((part, index, parts) => (
          <PathButton
            key={`${part}-${index}`}
            label={part}
            onClick={() => onRevealDirectory(parts.slice(0, index + 1).join('/'))}
          />
        ))}
      </div>

      <div ref={treeSize.ref} className="relative min-h-0 flex-1 overflow-hidden p-2">
        <ArboristTree<FileTreeNode>
          data={fileTree}
          disableDrag={true}
          disableEdit={true}
          disableMultiSelection={true}
          height={height}
          idAccessor="id"
          indent={18}
          initialOpenState={{ [fileRootId]: true }}
          openByDefault={false}
          overscanCount={4}
          rowHeight={34}
          selection={fileNodeId(selectedFilePath)}
          width={width}
          onActivate={(node) => {
            void onActivateFileNode(node)
          }}
          onToggle={(id) => {
            void onLoadFileNode(id)
          }}
        >
          {FileTreeNodeRenderer}
        </ArboristTree>

        {fileLoading || fileBusy ? (
          <div className="pointer-events-none absolute right-3 top-3 inline-flex items-center rounded-md border bg-card px-2 py-1 text-xs text-muted-foreground shadow-sm">
            <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden={true} />
            处理中
          </div>
        ) : null}
      </div>
    </aside>
  )
}

function FileTreeNodeRenderer({ node, style, dragHandle }: NodeRendererProps<FileTreeNode>) {
  const isDirectory = node.data.type === 'directory'
  const Icon = isDirectory ? (node.isOpen ? FolderOpen : Folder) : File
  const ChevronIcon = node.isOpen ? ChevronDown : ChevronRight

  return (
    <div ref={dragHandle} style={style} className="flex h-full min-w-0 items-center gap-1 pr-2 text-sm">
      {isDirectory ? (
        <button
          type="button"
          className="flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-accent-foreground"
          onClick={(event) => {
            event.stopPropagation()
            node.toggle()
          }}
          title={node.isOpen ? '收起目录' : '展开目录'}
        >
          <ChevronIcon className="size-3.5" aria-hidden={true} />
        </button>
      ) : (
        <span className="size-5 shrink-0" aria-hidden={true} />
      )}

      <div
        className={cn(
          'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2',
          node.isSelected && 'bg-accent text-accent-foreground',
          !node.isSelected && 'hover:bg-accent/60',
        )}
      >
        <Icon className={cn('size-4 shrink-0', isDirectory ? 'text-primary' : 'text-muted-foreground')} aria-hidden={true} />
        <span className="min-w-0 flex-1 truncate">{node.data.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {isDirectory ? '目录' : formatBytes(node.data.size)}
        </span>
      </div>
    </div>
  )
}

function PathButton({
  label,
  icon: Icon,
  onClick,
}: {
  label: string
  icon?: LucideIcon
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
    >
      {Icon ? <Icon className="size-3.5" aria-hidden={true} /> : null}
      {label}
    </button>
  )
}

function useElementSize<T extends HTMLElement>() {
  const ref = useRef<T | null>(null)
  const [size, setSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const element = ref.current
    if (!element) return

    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return
      setSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      })
    })

    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return { ref, size }
}

interface FileTreeNode {
  id: string
  name: string
  path: string
  type: 'file' | 'directory'
  size: number
  modifiedAt: number
  children?: FileTreeNode[]
}

function createFileRootNode(): FileTreeNode {
  return {
    id: fileRootId,
    name: '根目录',
    path: '',
    type: 'directory',
    size: 0,
    modifiedAt: 0,
    children: [],
  }
}

function runtimeEntryToFileNode(basePath: string, entry: RuntimeFileEntry): FileTreeNode {
  const path = joinPath(basePath, entry.name)
  return {
    id: fileNodeId(path),
    name: entry.name,
    path,
    type: entry.type,
    size: entry.size,
    modifiedAt: entry.modifiedAt,
    children: entry.type === 'directory' ? [] : undefined,
  }
}

function fileNodeId(path: string): string {
  const normalizedPath = normalizePath(path)
  return normalizedPath ? `file:${normalizedPath}` : fileRootId
}

function compareFileNodes(left: FileTreeNode, right: FileTreeNode): number {
  if (left.type !== right.type) return left.type === 'directory' ? -1 : 1
  return left.name.localeCompare(right.name, 'zh-Hans-CN')
}

function upsertFileChildren(nodes: FileTreeNode[], path: string, children: FileTreeNode[]): FileTreeNode[] {
  return nodes.map((node) => {
    if (node.path === path && node.type === 'directory') {
      return { ...node, children }
    }
    if (!node.children) return node
    return { ...node, children: upsertFileChildren(node.children, path, children) }
  })
}

function findFileNode(nodes: FileTreeNode[], id: string): FileTreeNode | null {
  for (const node of nodes) {
    if (node.id === id) return node
    const child = node.children ? findFileNode(node.children, id) : null
    if (child) return child
  }
  return null
}








function pathParts(path: string): string[] {
  return normalizePath(path).split('/').filter(Boolean)
}

function displayPath(path: string): string {
  return path ? `/home/agent/${path}` : '/home/agent'
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

function joinPath(base: string, name: string): string {
  return [normalizePath(base), normalizePath(name)].filter(Boolean).join('/')
}

function parentPath(path: string): string {
  const parts = pathParts(path)
  parts.pop()
  return parts.join('/')
}


function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

function fileToBase64(file: globalThis.File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? '')
      resolve(result.includes(',') ? result.split(',')[1] ?? '' : result)
    }
    reader.onerror = () => reject(reader.error ?? new Error('文件读取失败'))
    reader.readAsDataURL(file)
  })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}


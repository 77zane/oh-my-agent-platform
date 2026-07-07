/**
 * Files API（Runtime Contract v1.1 新增）：容器内用户卷的文件管理。
 * Host 是容器内唯一服务，平台的文件管理 UI 经由这组端点访问 /home/agent。
 * 语义对齐 docs/runtime-contract-v1.md §7.1。
 */

import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ContractError } from "./contract.ts";

export interface FileEntry {
  name: string;
  type: "file" | "directory";
  size: number;
  modifiedAt: number;
}

/** 归一化相对路径并防越界：返回根内的绝对路径 */
export function safePath(root: string, relative: string): string {
  const cleaned = relative.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const target = path.resolve(root, cleaned);
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new ContractError(422, "invalid_request", "path escapes the user runtime root");
  }
  return target;
}

function safeFileName(name: string): string {
  const cleaned = name.trim();
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("/") || cleaned.includes("\\")) {
    throw new ContractError(422, "invalid_request", "invalid file name");
  }
  return cleaned;
}

function entryOf(target: string): FileEntry {
  const stat = statSync(target);
  return {
    name: path.basename(target),
    type: stat.isDirectory() ? "directory" : "file",
    size: stat.size,
    modifiedAt: Math.floor(stat.mtimeMs),
  };
}

export function listFiles(root: string, relative: string): { path: string; items: FileEntry[] } {
  const target = safePath(root, relative);
  if (!existsSync(target)) return { path: relative, items: [] };
  const items = readdirSync(target)
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    .map((name) => entryOf(path.join(target, name)));
  return { path: relative, items };
}

/** 返回可下载文件的绝对路径；目标不存在或不是文件时抛 404 */
export function resolveDownload(root: string, relative: string): string {
  const target = safePath(root, relative);
  if (!existsSync(target) || !statSync(target).isFile()) {
    throw new ContractError(404, "file_not_found", "file was not found");
  }
  return target;
}

export function createFolder(root: string, relative: string): FileEntry {
  const target = safePath(root, relative);
  mkdirSync(target, { recursive: true });
  return entryOf(target);
}

export function uploadFile(
  root: string,
  input: { path?: string; name: string; contentBase64: string },
): FileEntry {
  const name = safeFileName(input.name);
  const dir = safePath(root, input.path ?? "");
  const target = path.join(dir, name);
  safePath(root, path.relative(path.resolve(root), target)); // name 已过滤分隔符，双保险
  mkdirSync(dir, { recursive: true });
  writeFileSync(target, Buffer.from(input.contentBase64, "base64"));
  return entryOf(target);
}

export function renameFile(root: string, relative: string, name: string): FileEntry {
  const target = safePath(root, relative);
  if (!existsSync(target)) throw new ContractError(404, "file_not_found", "path was not found");
  const destination = path.join(path.dirname(target), safeFileName(name));
  if (existsSync(destination)) throw new ContractError(409, "file_exists", "destination already exists");
  renameSync(target, destination);
  return entryOf(destination);
}

export function deleteFile(root: string, relative: string): { deleted: boolean } {
  const target = safePath(root, relative);
  if (target === path.resolve(root)) {
    throw new ContractError(422, "invalid_request", "cannot delete the user runtime root");
  }
  if (!existsSync(target)) return { deleted: false };
  rmSync(target, { recursive: true, force: true });
  return { deleted: true };
}

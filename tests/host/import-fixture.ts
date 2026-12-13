import type { HostImportPorts } from '../../src/import-host.js'
import type { McpScopeDoc } from '../../src/shared/model.js'
import { makeLogger, type CapturingLogger } from '../support/fixture-kit.ts'

export interface ImportWorldOptions {
  files?: Record<string, string>
  directories?: readonly string[]
  env?: Record<string, string | undefined>
  home?: string
  doc?: McpScopeDoc
  managedNames?: readonly string[]
  reservedRuntimeNames?: readonly string[]
  workspaceIds?: readonly string[]
  logger?: CapturingLogger
}

export interface ImportWorld {
  ports: HostImportPorts
  logger: CapturingLogger
  files: Map<string, string>
  doc: McpScopeDoc
}

export const TEST_HOME = '/home/test'
export const CODEX_PATH = '/home/test/.codex/config.toml'
export const CLAUDE_PATH = '/home/test/.claude.json'

function emptyDoc(): McpScopeDoc {
  return { servers: [], overrides: {}, disabled: {} }
}

export function createImportWorld(options: ImportWorldOptions = {}): ImportWorld {
  const files = new Map(Object.entries(options.files ?? {}))
  const directories = new Set(options.directories ?? [])
  const envMap = options.env ?? {}
  const doc = options.doc ?? emptyDoc()
  const logger = options.logger ?? makeLogger()
  const workspaceIds = options.workspaceIds ?? ['ws-1', 'ws-2']
  const managed = options.managedNames ?? []
  const reserved = options.reservedRuntimeNames ?? []
  const ports: HostImportPorts = {
    readFile: async (path: string): Promise<string> => {
      const value = files.get(path)
      if (value !== undefined) return value
      const error = new Error('missing file') as Error & { code?: string }
      error.code = 'ENOENT'
      throw error
    },
    stat: async (path: string): Promise<{ isDirectory(): boolean }> => {
      if (!directories.has(path)) throw new Error('missing directory')
      return { isDirectory: () => true }
    },
    fileSize: async (path: string): Promise<number> => {
      const value = files.get(path)
      if (value === undefined) {
        const error = new Error('missing file') as Error & { code?: string }
        error.code = 'ENOENT'
        throw error
      }
      return Buffer.byteLength(value, 'utf8')
    },
    env: (name: string): string | undefined => envMap[name],
    home: (): string => options.home ?? TEST_HOME,
    workspaceRegistry: { list: () => workspaceIds.map((id) => ({ id })) },
    getDoc: () => doc,
    managedNames: () => managed,
    reservedRuntimeNames: () => reserved,
    logger,
  }
  return { ports, logger, files, doc }
}

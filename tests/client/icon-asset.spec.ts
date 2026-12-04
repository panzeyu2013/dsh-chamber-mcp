/**
 * Package-icon drift guard.
 *
 * dsh reads the Plugins-page artwork from `package.json.icon` (app-boot
 * `iconOf()`), turns those bytes into a data URL and renders that as an <img>.
 * The inlined plug glyph (the settings-nav seat, the tool row and the
 * "MCP registered" notice) is the same mark, so this suite pins the two
 * together: the paths must stay byte-identical and the shipped SVG must keep
 * everything an <img> load needs (xmlns, a 24-unit viewBox, a fixed ink).
 */
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { McpPlugIcon } from '../../src/client/tool-card/icon.tsx'

const readText = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')
const icon = readText('../../icon.svg')
const manifest = JSON.parse(readText('../../package.json')) as { icon?: string; files?: string[] }
const pathData = (markup: string): string[] => [...markup.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1] ?? '')

describe('package icon', () => {
  it('is wired through the manifest and the publish whitelist', () => {
    expect(manifest.icon).toBe('icon.svg')
    expect(manifest.files).toContain('icon.svg')
  })

  it('reproduces the inlined plug geometry exactly', () => {
    const rendered = renderToStaticMarkup(createElement(McpPlugIcon, { size: 36 }))
    expect(pathData(icon)).toEqual(pathData(rendered))
    expect(pathData(icon)).toHaveLength(4)
  })

  it('carries what an <img> load needs', () => {
    const root = icon.match(/<svg\b[^>]*>/)?.[0] ?? ''
    expect(root).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(root).toContain('viewBox="0 0 24 24"')
    expect(root).toContain('width="36"')
    expect(root).toContain('height="36"')
    expect(root).toContain('stroke-width="2"')
    expect(root).toContain('stroke-linecap="round"')
    expect(root).toContain('stroke-linejoin="round"')
    expect(icon).toContain('gradientUnits="userSpaceOnUse"')
    expect(icon).toContain('id="mcp-plug-ink"')
    expect(icon).not.toMatch(/<script|<style|<image|<foreignObject/i)
  })

  it('stays inside the app-boot icon budget', () => {
    expect(Buffer.byteLength(icon)).toBeLessThanOrEqual(256 * 1024)
  })
})

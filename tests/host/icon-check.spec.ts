import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PLUG_PATHS, iconProblems, stripSvgComments } from '../../scripts/icon-check.mjs'
import { McpPlugIcon } from '../../src/client/tool-card/icon.tsx'

const shippedIcon = readFileSync(new URL('../../icon.svg', import.meta.url), 'utf8')
const iconComponent = readFileSync(new URL('../../src/client/tool-card/icon.tsx', import.meta.url), 'utf8')
const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { icon?: string; files?: string[] }
const pathData = (markup: string): string[] => [...markup.matchAll(/<path d="([^"]+)"/g)].map((match) => match[1] ?? '')

/** Minimal valid plug mark; `extra` is inserted before the closing root. */
const validIcon = (extra = ''): string => [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
  ...PLUG_PATHS.map((d) => `  <path d="${d}"/>`),
  ...(extra === '' ? [] : ['  ' + extra]),
  '</svg>',
].join('\n')

const problemsOf = (text: string): string => iconProblems(text).join('\n')

describe('package icon contract', () => {
  it('accepts the shipped icon.svg', () => {
    expect(iconProblems(shippedIcon)).toEqual([])
  })

  it('accepts a minimal plug mark', () => {
    expect(iconProblems(validIcon())).toEqual([])
  })

  it('keeps PLUG_PATHS in sync with src/client/tool-card/icon.tsx', () => {
    const arrayBody = /const MCP_PLUG_PATHS = \[([\s\S]*?)\]\s*as const/.exec(iconComponent)?.[1]
    expect(arrayBody).toBeTruthy()
    const componentPaths = [...(arrayBody ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1] ?? '')
    expect(componentPaths).toEqual([...PLUG_PATHS])
  })

  it('ignores <path>/<image>/</svg> prose inside comments', () => {
    const commented = validIcon('<!-- <path d="M0 0"/> <image href="x"/> </svg> -->')
    expect(iconProblems(commented)).toEqual([])
    // A comment BEFORE the root is also prose, not a preceding element.
    expect(iconProblems('<!-- <path d="evil"/> -->\n' + validIcon())).toEqual([])
    expect(stripSvgComments('a<!-- x -->b')).toBe('ab')
  })

  it('is case-sensitive about SVG element names (XML/SVG are)', () => {
    expect(problemsOf(validIcon().replace('<path', '<PATH'))).toContain('outside the plug mark: PATH')
    expect(problemsOf(validIcon('<lineargradient id="x"></lineargradient>'))).toContain('lineargradient')
    expect(problemsOf(validIcon('<linearGradient id="x"></linearGradient>'))).toBe('')
  })

  it('rejects XML-illegal comment bodies and comment markers in attributes', () => {
    expect(problemsOf(validIcon('<!-- a -- b -->'))).toContain('comment body contains')
    const attribute = validIcon().replace('viewBox="0 0 24 24"', 'viewBox="0 0 24 24" data-x="<!--"')
    expect(problemsOf(attribute)).toContain('raw "<"')
  })

  it('rejects an extra element outside the plug mark (circle)', () => {
    const problems = problemsOf(validIcon('<circle cx="1" cy="1" r="1"/>'))
    expect(problems).toContain('outside the plug mark: circle')
  })

  it('rejects self-contained escape hatches in markup', () => {
    const problems = problemsOf(validIcon('<script>alert(1)</script>'))
    expect(problems).toContain('must stay self-contained')
  })

  it('rejects a bare closing tag (not well-formed XML)', () => {
    expect(problemsOf(validIcon('</path>'))).toContain('without a matching open')
  })

  it('rejects raw text such as x < y (not well-formed XML)', () => {
    const problems = problemsOf(validIcon('x < y'))
    expect(problems).toMatch(/raw text between elements|malformed tag/)
  })

  it('rejects an unclosed child element', () => {
    expect(problemsOf(validIcon('<stop offset="0">'))).toContain('without a matching open')
  })

  it('rejects an unclosed comment', () => {
    expect(problemsOf(validIcon('<!-- still prose'))).toContain('unclosed <!-- comment')
  })

  it('requires the root element to be first and to carry xmlns/viewBox', () => {
    const notFirst = '<defs></defs>' + validIcon()
    expect(problemsOf(notFirst)).toContain('begin with the <svg>')
    expect(problemsOf(validIcon().replace(' xmlns="http://www.w3.org/2000/svg"', ''))).toContain('xmlns attribute')
    expect(problemsOf(validIcon().replace('viewBox="0 0 24 24"', 'viewBox="0 0 48 48"'))).toContain('24-unit canvas')
  })

  it('rejects drifted plug-mark paths', () => {
    const drifted = validIcon().replace(PLUG_PATHS[0] ?? '', 'M12 22v-6')
    expect(problemsOf(drifted)).toContain('paths drifted from the plugin plug mark')
  })

  it('rejects repeated attributes', () => {
    const duplicate = validIcon().replace('xmlns="http://www.w3.org/2000/svg"', 'xmlns="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg"')
    expect(problemsOf(duplicate)).toContain('repeats the "xmlns" attribute')
  })
})

describe('package icon asset', () => {
  it('is wired through the manifest and the publish whitelist', () => {
    expect(manifest.icon).toBe('icon.svg')
    expect(manifest.files).toContain('icon.svg')
  })

  it('reproduces the inlined plug geometry exactly', () => {
    const rendered = renderToStaticMarkup(createElement(McpPlugIcon, { size: 36 }))
    expect(pathData(shippedIcon)).toEqual(pathData(rendered))
    expect(pathData(shippedIcon)).toHaveLength(4)
  })

  it('carries what an <img> load needs', () => {
    const root = shippedIcon.match(/<svg\b[^>]*>/)?.[0] ?? ''
    expect(root).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(root).toContain('viewBox="0 0 24 24"')
    expect(root).toContain('width="36"')
    expect(root).toContain('height="36"')
    expect(root).toContain('stroke-width="2"')
    expect(root).toContain('stroke-linecap="round"')
    expect(root).toContain('stroke-linejoin="round"')
    expect(shippedIcon).toContain('gradientUnits="userSpaceOnUse"')
    expect(shippedIcon).toContain('id="mcp-plug-ink"')
    expect(shippedIcon).not.toMatch(/<script|<style|<image|<foreignObject/i)
  })

  it('stays inside the app-boot icon budget', () => {
    expect(Buffer.byteLength(shippedIcon)).toBeLessThanOrEqual(256 * 1024)
  })
})

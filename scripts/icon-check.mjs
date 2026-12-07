/**
 * Pure package-icon validation (the app-boot icon contract).
 *
 * Letting `iconProblems()` live outside verify-package.mjs keeps the contract
 * testable without npm pack. Every check inspects COMMENT-STRIPPED markup:
 * the icon's long license comment mentions `<img>` and must never be mistaken
 * for an element (the old gate only stripped comments for its element
 * allowlist, so prose could fail the release or satisfy a check).
 *
 * Comments are removed by a tag/quote-aware state machine (not a text
 * replace): a `<!--` inside an attribute stays raw markup (and is rejected), an
 * unclosed comment is a problem, and an XML-illegal `--` inside a comment body
 * is rejected. Element names stay case-sensitive (XML is), so `<PATH>` does
 * not stand in for `<path>` and `linearGradient` is not silently accepted as
 * `lineargradient`.
 *
 * A malformed SVG is a SILENT <img> fallback in the browser, so the markup is
 * scanned as a strict XML subset before the plug-mark assertions: balanced
 * tags (root first/last), no raw text, no unescaped `<`/`&`, unique attributes.
 *
 * @module
 */

/** The four plug-mark geometries, byte-identical to src/client/tool-card/icon.tsx. */
export const PLUG_PATHS = Object.freeze([
  'M12 22v-5',
  'M9 8V2',
  'M15 8V2',
  'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z',
])

/** Exactly the plug mark's element set (case-sensitive: XML element names are). */
const ALLOWED_ELEMENTS = new Set(['svg', 'path', 'defs', 'linearGradient', 'stop'])

/** Elements that would make the SVG load external/executable content. */
const SELF_CONTAINED_ELEMENTS = new Set(['script', 'style', 'image', 'foreignObject'])

const ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/

/**
 * Remove comments in TEXT content only: tags are copied verbatim (so a
 * `<!--` inside an attribute value reaches the XML scanner and is rejected),
 * and an unclosed comment/illegal `--` body is reported.
 */
function analyzeSvgText(text) {
  const problems = []
  let markup = ''
  let index = 0
  while (index < text.length) {
    if (text.startsWith('<!--', index)) {
      const end = text.indexOf('-->', index + 4)
      if (end === -1) {
        problems.push('icon.svg has an unclosed <!-- comment')
        break
      }
      if (text.slice(index + 4, end).includes('--')) {
        problems.push('icon.svg comment body contains "--" (XML forbids it)')
      }
      index = end + 3
      continue
    }
    if (text[index] === '<') {
      let tagEnd = index + 1
      let quote = ''
      while (tagEnd < text.length) {
        const char = text[tagEnd]
        if (quote !== '') {
          if (char === quote) quote = ''
        } else if (char === '"' || char === "'") {
          quote = char
        } else if (char === '>') {
          tagEnd += 1
          break
        }
        tagEnd += 1
      }
      markup += text.slice(index, tagEnd)
      index = tagEnd
      continue
    }
    markup += text[index]
    index += 1
  }
  return { markup, problems }
}

/** Remove every comment that starts in TEXT content; tags are left verbatim. */
export function stripSvgComments(text) {
  if (typeof text !== 'string') return ''
  return analyzeSvgText(text).markup
}

function countMatches(text, pattern) {
  return (text.match(pattern) ?? []).length
}

/**
 * Strict scan of the comment-stripped markup. Returns the parsed elements
 * (name/attrs/raw tag) plus structural problems; a malformed run stops the
 * scanner (further positions would only repeat the same diagnosis).
 */
function scanMarkup(markup) {
  const problems = []
  const elements = []
  const stack = []
  let cursor = 0
  while (cursor < markup.length) {
    const lt = markup.indexOf('<', cursor)
    const text = lt === -1 ? markup.slice(cursor) : markup.slice(cursor, lt)
    if (/[^\s]/.test(text)) {
      problems.push('icon.svg has raw text between elements (use escaped markup only)')
    }
    if (lt === -1) break
    if (markup.startsWith('<!--', lt)) {
      problems.push('icon.svg has a comment marker in markup (comments belong in text content)')
      break
    }
    if (markup.startsWith('</', lt)) {
      const closing = /^<\/([A-Za-z_][\w:.-]*)\s*>/.exec(markup.slice(lt))
      if (closing === null) {
        problems.push('icon.svg has a malformed closing tag near "' + markup.slice(lt, lt + 24) + '"')
        break
      }
      const name = closing[1] ?? ''
      const open = stack.pop()
      if (open !== name) {
        problems.push('icon.svg closes </' + name + '> without a matching open (expected </' + String(open) + '>)')
      }
      cursor = lt + closing[0].length
      continue
    }
    if (markup[lt + 1] === '!' || markup[lt + 1] === '?') {
      problems.push('icon.svg must not carry DOCTYPE/processing-instruction markup')
      break
    }
    const opening = /^<([A-Za-z_][\w:.-]*)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(markup.slice(lt))
    if (opening === null) {
      problems.push('icon.svg has a malformed tag near "' + markup.slice(lt, lt + 32) + '"')
      break
    }
    const name = opening[1] ?? ''
    const attrs = {}
    for (const attribute of (opening[2] ?? '').matchAll(/([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
      const attributeName = attribute[1] ?? ''
      const value = (attribute[2] ?? '').slice(1, -1)
      if (Object.hasOwn(attrs, attributeName)) {
        problems.push('icon.svg repeats the "' + attributeName + '" attribute on <' + name + '>')
      }
      attrs[attributeName] = value
      if (ENTITY.test(value)) problems.push('icon.svg has an unescaped "&" in the "' + attributeName + '" attribute')
      if (value.includes('<')) problems.push('icon.svg has a raw "<" in the "' + attributeName + '" attribute value')
    }
    const element = { name, attrs, raw: opening[0] }
    elements.push(element)
    if (opening[3] !== '/') stack.push(name)
    cursor = lt + opening[0].length
  }
  if (stack.length > 0) problems.push('icon.svg leaves <' + stack.join('>, <') + '> unclosed')
  return { problems, elements }
}

/**
 * All package-icon problems; an empty array means the icon may ship.
 *
 * @param {string} text raw icon.svg bytes
 * @returns {string[]}
 */
export function iconProblems(text) {
  if (typeof text !== 'string') return ['icon.svg must be UTF-8 text']
  const problems = []
  const analyzed = analyzeSvgText(text)
  problems.push(...analyzed.problems)
  const markup = analyzed.markup.trimStart()
  if (markup === '') return [...problems, 'icon.svg is empty']
  if (!/^<svg[\s>]/.test(markup)) {
    problems.push('icon.svg must begin with the <svg> root element (the root must be the first element)')
  }

  const scanned = scanMarkup(markup)
  problems.push(...scanned.problems)

  if (countMatches(markup, /<svg\b/g) !== 1 || countMatches(markup, /<\/svg>/g) !== 1) {
    problems.push('icon.svg must carry exactly one <svg> root')
  }
  if (!/^<svg\b[^>]*>[\s\S]*<\/svg>\s*$/.test(markup)) {
    problems.push('icon.svg must be one well-formed <svg> root with no trailing content')
  }

  const root = scanned.elements[0]
  if (!root || root.name !== 'svg') {
    problems.push('icon.svg must begin with the <svg> element (root is not the first element)')
  } else {
    if (!/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(root.raw)) {
      problems.push('icon.svg is missing the SVG xmlns attribute on its root — an <img> load would fail and fall back to the default artwork')
    }
    if (!/viewBox="0 0 24 24"/.test(root.raw)) {
      problems.push('icon.svg viewBox must stay on the shared 24-unit canvas (root attribute)')
    }
  }

  const names = scanned.elements.map((element) => element.name)
  const external = [...new Set(names.filter((name) => SELF_CONTAINED_ELEMENTS.has(name)))]
  if (external.length > 0) {
    problems.push('icon.svg must stay self-contained (no ' + external.join('/') + ')')
  }
  const unexpected = [...new Set(names.filter((name) => !ALLOWED_ELEMENTS.has(name) && !SELF_CONTAINED_ELEMENTS.has(name)))]
  if (unexpected.length > 0) {
    problems.push('icon.svg carries elements outside the plug mark: ' + unexpected.join(', '))
  }

  const iconPaths = scanned.elements
    .filter((element) => element.name === 'path')
    .map((element) => element.attrs.d ?? '')
  if (iconPaths.join('|') !== PLUG_PATHS.join('|')) {
    problems.push('icon.svg paths drifted from the plugin plug mark in src/client/tool-card/icon.tsx')
  }

  return problems
}

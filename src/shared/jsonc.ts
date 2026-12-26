/**
 * Remove `//` line and block comments that sit OUTSIDE string literals
 * (JSONC). String state is tracked, so `"https://host/x"` keeps its `//`.
 */
export function stripJsonComments(text: string): string {
  let out = ''
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inString) {
      out += char
      if (char === '\\' && index + 1 < text.length) {
        out += text[index + 1]!
        index += 1
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n' && text[index] !== '\r') index += 1
      out += '\n'
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      // Leave an invalid token for JSON.parse if the file ends inside a comment.
      if (index >= text.length) return out + '/*'
      index += 1
      out += ' '
      continue
    }
    out += char
  }
  return out
}

/** Drop `,` directly before a closing brace/bracket, outside strings. */
export function stripTrailingCommas(text: string): string {
  let out = ''
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (inString) {
      out += char
      if (char === '\\' && index + 1 < text.length) {
        out += text[index + 1]!
        index += 1
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      continue
    }
    if (char === ',') {
      let cursor = index + 1
      while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1
      const next = text[cursor]
      if (next === '}' || next === ']') {
        index = cursor - 1
        continue
      }
    }
    out += char
  }
  return out
}

import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { deriveCredentialKeyFromName, mintCredentialKey } from '../../src/client/credential-key.js'
import { EMPTY_DRAFT, draftFromServer, draftToServer } from '../../src/client/draft.js'
import { PLUGIN_CREDENTIAL_KEY_PATTERN } from '../../src/shared/defaults.js'
import type { StreamableHttpServerDef } from '../../src/shared/model.js'

const PATTERN = /^mcp-client\/mcp-scope-[0-9a-f]{12,16}$/

describe('stable OAuth credential keys', () => {
  it('mints unique keys in the plugin namespace', () => {
    const keys = new Set(Array.from({ length: 32 }, () => mintCredentialKey()))
    expect(keys.size).toBe(32)
    for (const key of keys) {
      expect(key).toMatch(PATTERN)
      // The host document gate and the mint use ONE namespace.
      expect(PLUGIN_CREDENTIAL_KEY_PATTERN.test(key)).toBe(true)
    }
  })

  it('derives the LEGACY key exactly like the host (sha256(name) first 16 hex)', async () => {
    const expected = 'mcp-client/mcp-scope-' + createHash('sha256').update('legacy-name').digest('hex').slice(0, 16)
    expect(await deriveCredentialKeyFromName('legacy-name')).toBe(expected)
    expect(PLUGIN_CREDENTIAL_KEY_PATTERN.test(expected)).toBe(true)
  })

  it('round-trips a persisted key through the draft and writes it back', () => {
    const server = draftToServer({
      ...EMPTY_DRAFT,
      name: 'remote',
      transport: 'streamable-http',
      url: 'https://example.test/mcp',
      oauthEnabled: true,
      oauthClientId: 'client-123',
      credentialKey: 'mcp-client/mcp-scope-0123456789ab',
    }).server as StreamableHttpServerDef
    expect(server.oauth?.credentialKey).toBe('mcp-client/mcp-scope-0123456789ab')
    const draft = draftFromServer(server)
    expect(draft.credentialKey).toBe('mcp-client/mcp-scope-0123456789ab')
    expect((draftToServer(draft).server as StreamableHttpServerDef).oauth?.credentialKey).toBe(
      'mcp-client/mcp-scope-0123456789ab',
    )
  })

  it('drops a stored key outside the plugin namespace at load and marks the migration', () => {
    const foreign = draftFromServer({
      serverName: 'remote',
      transport: 'streamable-http',
      url: 'https://example.test/mcp',
      oauth: { clientId: 'client-1', credentialKey: 'mcp-client/other' },
    })
    // Detection only: the foreign key is not carried (nor silently rewritten).
    expect(foreign.credentialKey).toBe('')
    expect(foreign.credentialKeyMigrated).toBe(true)
    // The clientId/scope survive so the user can save without re-typing them.
    expect(foreign.oauthEnabled).toBe(true)
    expect(foreign.oauthClientId).toBe('client-1')
    // A key in the plugin's own namespace (legacy derived or minted) loads as-is.
    for (const key of ['mcp-client/mcp-scope-0123456789ab', 'mcp-client/mcp-scope-' + 'b'.repeat(16)]) {
      const own = draftFromServer({
        serverName: 'remote',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        oauth: { credentialKey: key },
      })
      expect(own.credentialKey, key).toBe(key)
      expect(own.credentialKeyMigrated, key).toBe(false)
    }
    expect(EMPTY_DRAFT.credentialKeyMigrated).toBe(false)
  })

  it('never persists a key outside the plugin namespace', () => {
    // Both a non-mcp-client key and a grammar-valid foreign-namespace key hit
    // the SAME `PLUGIN_CREDENTIAL_KEY_PATTERN` gate in oauthConfigOf.
    for (const credentialKey of ['other/plugin/key', 'mcp-client/other']) {
      const server = draftToServer({
        ...EMPTY_DRAFT,
        name: 'remote',
        transport: 'streamable-http',
        url: 'https://example.test/mcp',
        oauthEnabled: true,
        credentialKey,
      }).server as StreamableHttpServerDef
      expect(server.oauth?.credentialKey, credentialKey).toBeUndefined()
    }
  })

  it('keeps the staged key across an OAuth off/on round trip in the draft', () => {
    const key = 'mcp-client/mcp-scope-0123456789ab'
    const enabled = draftFromServer({
      serverName: 'remote',
      transport: 'streamable-http',
      url: 'https://example.test/mcp',
      oauth: { credentialKey: key },
    })
    // OFF writes no block at all (the document cannot carry a bare key): a save
    // in that state cannot persist the key, so reopening that row later needs
    // re-authorization — the documented semantics...
    const off = { ...enabled, oauthEnabled: false }
    expect((draftToServer(off).server as StreamableHttpServerDef).oauth).toBeUndefined()
    // ...while the staged key itself stays in the draft for a later re-enable.
    expect(off.credentialKey).toBe(key)
    expect((draftToServer({ ...off, oauthEnabled: true }).server as StreamableHttpServerDef).oauth?.credentialKey).toBe(key)
  })
})

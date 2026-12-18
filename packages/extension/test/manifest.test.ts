import { describe, expect, it } from 'vitest';
import { EXTENSION_ID, INSTAGRAM_URL_PATTERN } from '@insta/shared';
import manifest from '../manifest.json';

/** Id da extensão a partir da chave pública (DER em base64): sha256, 32 primeiros hex, 0-f -> a-p. */
async function extensionIdFromKey(keyB64: string): Promise<string> {
  const der = Uint8Array.from(atob(keyB64), (c) => c.charCodeAt(0));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  return Array.from(hex, (h) => String.fromCharCode(97 + parseInt(h, 16))).join('');
}

describe('manifest', () => {
  it('a key fixa gera o EXTENSION_ID que o daemon aceita', async () => {
    expect(manifest.key).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(await extensionIdFromKey(manifest.key)).toBe(EXTENSION_ID);
  });
  it('só a chave pública (nunca a privada) está no manifest', () => {
    expect(JSON.stringify(manifest)).not.toMatch(/PRIVATE KEY/);
    // DER de chave pública RSA 2048 (SubjectPublicKeyInfo) começa assim.
    expect(manifest.key.startsWith('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A')).toBe(true);
  });
  it('permissões mínimas', () => {
    expect(manifest.manifest_version).toBe(3);
    expect([...manifest.permissions].sort()).toEqual(['alarms', 'scripting', 'storage', 'tabs']);
    expect(manifest.host_permissions).toEqual([INSTAGRAM_URL_PATTERN, 'http://127.0.0.1/*']);
    // document_start: o content script precisa estar lá antes dos scripts da página para o aperto de mão com o hook.
    // O hook (hook.js, main world) não está no manifest: o service worker o registra com chrome.scripting.
    expect(manifest.content_scripts).toEqual([{ matches: [INSTAGRAM_URL_PATTERN], js: ['content.js'], run_at: 'document_start' }]);
    expect(JSON.stringify(manifest)).not.toContain('hook.js');
    expect(manifest.background).toEqual({ service_worker: 'background.js' });
  });
});

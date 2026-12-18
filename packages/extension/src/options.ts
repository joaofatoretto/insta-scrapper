import { DEFAULT_PORT } from '@insta/shared';
import type { ConnectionStatus } from './connection';
import { GET_STATUS, RECONNECT } from './messages';

const LABELS: Record<string, string> = {
  idle: 'iniciando',
  no_token: 'sem token salvo: cole o token e salve',
  connecting: 'conectando ao daemon',
  authenticating: 'autenticando',
  connected: 'conectado ao daemon',
  disconnected: 'desconectado (o daemon está no ar? rode pnpm daemon no WSL); tentando de novo',
  auth_failed: 'token recusado pelo daemon: cole o token de ~/.config/insta/token e salve (só tenta de novo ao salvar)',
  version_mismatch: 'versão do protocolo diferente da do daemon: rode pnpm build e o deploy:win de novo',
  replaced: 'outra instância da extensão assumiu a conexão (tenta de novo em 5 min ou ao salvar)',
};

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tokenEl = byId<HTMLInputElement>('token');
const portEl = byId<HTMLInputElement>('port');
const statusEl = byId('status');
const msgEl = byId('msg');

async function load(): Promise<void> {
  const { token, port } = await chrome.storage.local.get(['token', 'port']);
  tokenEl.value = typeof token === 'string' ? token : '';
  const p = Number(port);
  portEl.value = String(Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULT_PORT);
}

async function save(): Promise<void> {
  const port = Number(portEl.value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    msgEl.textContent = 'Porta inválida.';
    return;
  }
  await chrome.storage.local.set({ token: tokenEl.value.trim(), port });
  // Salvar os mesmos valores não dispara storage.onChanged: pede a reconexão explicitamente.
  await chrome.runtime.sendMessage({ type: RECONNECT }).catch(() => undefined);
  msgEl.textContent = 'Salvo.';
  void refreshStatus();
  setTimeout(() => (msgEl.textContent = ''), 2000);
}

async function refreshStatus(): Promise<void> {
  try {
    const s = (await chrome.runtime.sendMessage({ type: GET_STATUS })) as ConnectionStatus | undefined;
    statusEl.textContent = 'Status: ' + (s ? (LABELS[s.state] ?? s.state) : 'sem resposta do service worker');
  } catch {
    statusEl.textContent = 'Status: sem resposta do service worker';
  }
}

byId('save').addEventListener('click', () => void save());
void load();
void refreshStatus();
setInterval(() => void refreshStatus(), 1000);

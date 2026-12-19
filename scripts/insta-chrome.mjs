#!/usr/bin/env node
// Abre o Chrome do insta-scrapper (scripts/insta-chrome.ps1) a partir do WSL. Sem argumentos, abre o Instagram, mas só se
// o ig_status do daemon não mostrar uma aba do Instagram já aberta: a extensão trabalha numa aba só. Outros argumentos
// (-Shortcut, -DryRun) vão direto para o script do Windows. --force abre mesmo com a aba já aberta.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const force = args.includes('--force');
const passThrough = args.filter((a) => a !== '--force');

/** 'open' se o ig_status mostra uma aba do Instagram, 'closed' se a extensão conectada diz que não há aba, ou o motivo de não saber. */
async function instagramState() {
  const configDir = process.env.INSTA_CONFIG_DIR || join(homedir(), '.config', 'insta');
  const port = Number(process.env.INSTA_PORT) || 47822;
  let token;
  try {
    token = readFileSync(join(configDir, 'token'), 'utf8').trim();
  } catch {
    return 'sem token em ' + configDir;
  }
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'ig_status' }),
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json();
    if (!body.ok) return body.error?.code ?? 'resposta inesperada';
    if (!body.result?.extensionConnected) return 'extensão desconectada';
    return body.result.tabOpen ? 'open' : 'closed';
  } catch {
    return 'daemon fora do ar';
  }
}

if (passThrough.length === 0 && !force) {
  const state = await instagramState();
  if (state === 'open') {
    console.log('O Instagram já está aberto no Chrome do insta-scrapper: não abri outra aba (a extensão trabalha numa só). Use --force para abrir mesmo assim.');
    process.exit(0);
  }
  if (state !== 'closed') console.log('Não deu para conferir se o Instagram já está aberto (' + state + '); abrindo o Chrome do insta-scrapper.');
}

const ps1 = join(dirname(fileURLToPath(import.meta.url)), 'insta-chrome.ps1');
const winPs1 = execFileSync('wslpath', ['-w', ps1], { encoding: 'utf8' }).trim();
const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', winPs1, ...passThrough], {
  encoding: 'utf8',
  cwd: '/mnt/c',
});
process.stdout.write(out);

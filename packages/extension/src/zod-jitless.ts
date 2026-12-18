// O CSP das extensões MV3 proíbe eval: o zod não deve nem tentar o modo JIT (a tentativa já gera um aviso de CSP).
// Importado antes de tudo no service worker.
import { config } from 'zod';

config({ jitless: true });

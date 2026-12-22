// What does a first interactive launch in an empty config dir show?
import { interactive, sandbox, sleep } from './lib.mjs';
import { startStub } from './stub.mjs';
const sb = sandbox('e-session-identity');
const stub = await startStub(() => [{ text: 'stub reply' }]);
const s = interactive(sb, stub);
for (let i = 0; i < 4; i++) { await sleep(2500); console.log(`--- screen ${i}\n${s.screen(22)}`); if (i < 3) s.key('enter'); }
await s.quit(); await stub.close();
console.log('requests', stub.requests.length, 'hooks', sb.hooks().map((h) => h.tag).join(','));

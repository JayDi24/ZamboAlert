// Lets `node --test` load app modules that import siblings without the ".ts"
// extension (as Metro and TypeScript allow). Test tooling only.
import { register } from 'node:module';

register('./ts-resolver.mjs', import.meta.url);

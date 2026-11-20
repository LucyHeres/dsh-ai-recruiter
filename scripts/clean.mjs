import { rm } from 'node:fs/promises'
await rm(new URL('../lib/', import.meta.url), { recursive: true, force: true })
// Remove output left by versions that built to dist/.
await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true })

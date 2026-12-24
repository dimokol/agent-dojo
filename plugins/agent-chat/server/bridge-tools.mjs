// Writes bridge-tools.h, the tool list the bridge offers while no daemon answers. Run after a change
// to tools.mjs, then build the bridges again: node plugins/agent-chat/server/bridge-tools.mjs
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tools } from './tools.mjs'

export const header = () => `// Written by bridge-tools.mjs from tools.mjs. Do not edit.\n#define BRIDGE_TOOLS ${JSON.stringify(JSON.stringify(tools))}\n`
if (process.argv[1] === fileURLToPath(import.meta.url)) fs.writeFileSync(new URL('bridge-tools.h', import.meta.url), header())

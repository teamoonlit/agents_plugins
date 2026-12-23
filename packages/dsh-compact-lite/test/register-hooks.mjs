import { registerHooks } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
if (installDir === undefined || installDir.length === 0) {
  throw new Error('DSH_INSTALL_DIR is required to run dsh-compact-lite tests')
}
const parentURL = pathToFileURL(path.join(installDir, 'package.json')).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) {
      return nextResolve(specifier, { ...context, parentURL })
    }
    return nextResolve(specifier, context)
  },
})

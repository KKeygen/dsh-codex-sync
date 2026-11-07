/** Resolve official packages from the active runtime before installation guesses. */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function hostAnchors(env = process.env, execPath = process.execPath, entry = process.argv[1]) {
  const candidates = []
  if (env.DSH_CHECKOUT) candidates.push(join(env.DSH_CHECKOUT, 'package.json'))
  for (const path of [entry, execPath].filter(Boolean)) {
    const asar = path.match(/^(.*?\.asar)(?:\/|$)/)?.[1]
    if (asar) candidates.push(join(asar, 'dsh', 'package.json'))
    const app = path.match(/^(.*?\.app)\/Contents\//)?.[1]
    if (app) candidates.push(join(app, 'Contents/Resources/app.asar/dsh/package.json'))
    if (path === entry) candidates.push(path)
  }
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  if (env.DSH_PROFILE) candidates.push(join(home, 'profiles', env.DSH_PROFILE, 'package.json'))
  candidates.push(
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json',
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/package.json',
    '/Applications/DSH Desktop.app/Contents/Resources/app/package.json',
    '/Applications/DSH Desktop.app/Contents/Resources/app.asar.unpacked/package.json',
    join(home, 'profiles/desktop/package.json'), join(home, 'profiles/web/package.json'),
  )
  // Nonexistent fake anchors can accidentally resolve an ancestor's packages.
  return [...new Set(candidates)].filter(path => existsSync(path))
}

export function loadHostModule(name) {
  for (const anchor of hostAnchors()) {
    try { return createRequire(anchor)(name) } catch { /* next valid anchor */ }
  }
  return createRequire(import.meta.url)(name)
}

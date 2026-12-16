import { createRequire } from 'node:module';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Resolve built public package exports from a DSH source checkout or an installed node_modules tree. */
export async function harnessSource(source) {
  if (!source) throw new Error('Set DSH_SOURCE_DIR to a built deepseek-harness checkout or an installation directory containing node_modules.');
  const packages = new Map();
  async function add(dir) {
    try { const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')); packages.set(manifest.name, { dir, manifest }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const root = resolve(source);
  try {
    for (const group of await readdir(join(root, 'packages'), { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      for (const pkg of await readdir(join(root, 'packages', group.name), { withFileTypes: true })) {
        if (pkg.isDirectory()) await add(join(root, 'packages', group.name, pkg.name));
      }
    }
    for (const pkg of await readdir(join(root, 'vendor'), { withFileTypes: true })) if (pkg.isDirectory()) await add(join(root, 'vendor', pkg.name));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (packages.size === 0) {
    try {
      for (const entry of await readdir(join(root, 'node_modules'), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('@')) {
          for (const pkg of await readdir(join(root, 'node_modules', entry.name), { withFileTypes: true })) {
            if (pkg.isDirectory()) await add(join(root, 'node_modules', entry.name, pkg.name));
          }
        } else await add(join(root, 'node_modules', entry.name));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const importPackage = async name => {
    const packageName = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];
    const found = packages.get(packageName); if (!found) throw new Error(`Harness source has no ${name}`);
    const ownRequire = createRequire(join(resolve(found.dir), 'package.json'));
    return import(pathToFileURL(ownRequire.resolve(name)).href);
  };
  return { importPackage, packages };
}

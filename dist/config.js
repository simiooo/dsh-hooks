import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseToml } from 'smol-toml';
import { EVENTS, object } from './protocol.js';
const sha = (s) => createHash('sha256').update(s).digest('hex');
export { sha };
const expandHome = (p) => p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(2)) : p;
export const controlsPath = (options) => resolve(expandHome(options.controlsPath ?? join(options.pluginDataRoot ?? join(homedir(), '.dsh', 'hooks-data'), 'controls.json')));
export const hooksConfigDir = (options) => resolve(expandHome(options.hooksDir ?? join(homedir(), '.dsh', 'hooks')));
/** Create the DSH-owned hooks file once at plugin startup without overwriting user edits. */
export function ensureOwnHooksConfig(options) {
    const dir = hooksConfigDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        writeFileSync(join(dir, 'hooks.json'), '{\n  "hooks": {}\n}\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    }
    catch (error) {
        if (error.code !== 'EEXIST')
            throw error;
    }
}
const handlerId = (source, event, group, handler, command, namespace) => sha(JSON.stringify([source, namespace, event, group, handler, command]));
export function parseHooks(raw, source, env = {}, platform = process.platform, namespace = '') {
    if (!object(raw) || !object(raw.hooks))
        throw new Error(`${source}: expected a hooks object`);
    const hooks = [], diagnostics = [];
    for (const [event, groups] of Object.entries(raw.hooks)) {
        if (!EVENTS.includes(event)) {
            diagnostics.push(`${source}: unsupported event ${event}`);
            continue;
        }
        if (!Array.isArray(groups))
            throw new Error(`${source}: ${event} must be an array`);
        for (const [groupIndex, group] of groups.entries()) {
            if (!object(group) || !Array.isArray(group.hooks))
                throw new Error(`${source}: invalid ${event} group`);
            const matcher = ['UserPromptSubmit', 'Stop', 'Interrupt'].includes(event) ? undefined : group.matcher;
            if (matcher !== undefined && typeof matcher !== 'string')
                throw new Error(`${source}: matcher must be a string`);
            if (typeof matcher === 'string' && matcher !== '*' && matcher !== '')
                new RegExp(matcher);
            if (matcher === undefined && group.matcher !== undefined)
                diagnostics.push(`${source}: ignoring matcher for ${event}`);
            for (const [handlerIndex, rawHook] of group.hooks.entries()) {
                if (!object(rawHook))
                    throw new Error(`${source}: invalid handler`);
                if (rawHook.type !== 'command') {
                    diagnostics.push(`${source}: skipping ${String(rawHook.type)} handler on ${event}`);
                    continue;
                }
                const windowsCommand = rawHook.commandWindows ?? rawHook.command_windows;
                const command = platform === 'win32' && typeof windowsCommand === 'string' ? windowsCommand : rawHook.command;
                if (typeof command !== 'string' || !command.trim())
                    throw new Error(`${source}: command must be nonempty`);
                const timeout = rawHook.timeout ?? rawHook.timeoutSec;
                if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2_147_483_647))
                    throw new Error(`${source}: timeout must be positive timer-safe seconds`);
                if (rawHook.async !== undefined && typeof rawHook.async !== 'boolean')
                    throw new Error(`${source}: async must be boolean`);
                const limit = rawHook.additionalContextLimit ?? 2500;
                if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)
                    throw new Error(`${source}: invalid additionalContextLimit`);
                if (rawHook.additionalContextLimit !== undefined && ['Stop', 'Interrupt', 'SessionEnd', 'PreCompact', 'PostCompact'].includes(event))
                    diagnostics.push(`${source}: ignoring additionalContextLimit for ${event}: this event cannot emit additionalContext`);
                hooks.push({ id: handlerId(source, event, groupIndex, handlerIndex, command, namespace),
                    permissionId: sha(JSON.stringify([source, namespace, event, typeof rawHook.id === 'string' && rawHook.id.trim() ? { id: rawHook.id } : { command, matcher }])),
                    event: event, command, async: rawHook.async === true && event !== 'SessionEnd', source, env,
                    additionalContextLimit: limit, ...(matcher === undefined ? {} : { matcher: matcher }),
                    ...(timeout === undefined ? {} : { timeout: timeout }),
                    ...(typeof rawHook.statusMessage === 'string' ? { statusMessage: rawHook.statusMessage } : {}), });
            }
        }
    }
    return { hooks, diagnostics };
}
async function exists(path) {
    try {
        await stat(path);
        return true;
    }
    catch (e) {
        if (e.code === 'ENOENT')
            return false;
        throw e;
    }
}
export async function projectRoot(cwd) {
    let at = resolve(cwd);
    for (;;) {
        if (await exists(join(at, '.git')))
            return at;
        const parent = dirname(at);
        if (parent === at)
            return resolve(cwd);
        at = parent;
    }
}
/** Content hashing rather than mtime detects atomic saves and same-size replacements. */
export async function loadSnapshot(cwd, options = {}, inspect = false, overrides = new Map()) {
    const platform = options.shellFlavor === 'posix' ? 'linux' : options.shellFlavor === 'powershell' ? 'win32' : process.platform;
    const hooks = [], diagnostics = [], content = new Map();
    const targets = new Map();
    const sources = [];
    const sourceOf = (path, kind) => {
        let source = sources.find(source => source.path === path);
        if (!source) {
            source = { id: sha(path), path, kind, hooks: [], issues: [], errors: [] };
            sources.push(source);
        }
        return source;
    };
    const accept = (raw, path, kind, env, namespace = '') => {
        const source = sourceOf(path, kind);
        try {
            const parsed = parseHooks(raw, path, env, platform, namespace);
            hooks.push(...parsed.hooks);
            diagnostics.push(...parsed.diagnostics);
            source.issues.push(...parsed.diagnostics);
        }
        catch (error) {
            if (!inspect)
                throw error;
            source.errors.push(String(error));
            source.issues.push(String(error));
        }
        if (!inspect || !object(raw) || !object(raw.hooks))
            return;
        for (const [event, groups] of Object.entries(raw.hooks)) {
            if (!Array.isArray(groups))
                continue;
            for (const [groupIndex, group] of groups.entries()) {
                if (!object(group) || !Array.isArray(group.hooks))
                    continue;
                for (const [handlerIndex, handler] of group.hooks.entries()) {
                    if (!object(handler))
                        continue;
                    const windows = handler.commandWindows ?? handler.command_windows;
                    const command = String(platform === 'win32' && typeof windows === 'string' ? windows : handler.command ?? '');
                    let supported = EVENTS.includes(event) && handler.type === 'command';
                    let problem = !supported ? `Unsupported ${!EVENTS.includes(event) ? `event ${event}` : `handler ${String(handler.type)}`}` : undefined;
                    if (supported)
                        try {
                            parseHooks({ hooks: { [event]: [{ ...group, hooks: [handler] }] } }, path, env, platform);
                        }
                        catch (error) {
                            supported = false;
                            problem = String(error);
                        }
                    source.hooks.push({ id: handlerId(path, event, groupIndex, handlerIndex, command, namespace), event, command,
                        name: typeof handler.statusMessage === 'string' ? handler.statusMessage : typeof handler.name === 'string' ? handler.name : command || String(handler.type),
                        timeout: typeof (handler.timeout ?? handler.timeoutSec) === 'number' ? Number(handler.timeout ?? handler.timeoutSec) : ['Interrupt', 'SessionEnd'].includes(event) ? 1 : (options.defaultTimeoutMs ?? 600_000) / 1000,
                        async: handler.async === true && event !== 'SessionEnd', enabled: supported, supported,
                        ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}), ...(problem ? { problem } : {}) });
                }
            }
        }
    };
    const record = async (file, required = false) => {
        const path = resolve(expandHome(file));
        if (content.has(path))
            return content.get(path);
        try {
            const text = overrides.get(path) ?? await readFile(path, 'utf8');
            try {
                targets.set(path, await realpath(path));
            }
            catch (error) {
                if (!overrides.has(path))
                    throw error;
                targets.set(path, undefined);
            }
            content.set(path, text);
            return text;
        }
        catch (error) {
            if (!required && error.code === 'ENOENT') {
                content.set(path, undefined);
                return undefined;
            }
            throw error;
        }
    };
    const added = new Set();
    const read = async (file, env = {}, required = false, kind = 'custom') => {
        const path = resolve(expandHome(file));
        if (added.has(path))
            return;
        added.add(path);
        let text;
        try {
            text = await record(path, required);
        }
        catch (error) {
            if (!inspect)
                throw error;
            const source = sourceOf(path, kind);
            source.issues.push(String(error));
            source.errors.push(String(error));
            if (error.code === 'ENOENT')
                source.missing = true;
            return;
        }
        if (text === undefined)
            return;
        let raw;
        try {
            raw = path.endsWith('.toml') ? parseToml(text) : JSON.parse(text.replace(/^\uFEFF/, ''));
        }
        catch (error) {
            if (!inspect)
                throw error;
            const source = sourceOf(path, kind);
            source.issues.push(String(error));
            source.errors.push(String(error));
            return;
        }
        // Ordinary Codex config.toml files need not have a hooks table.
        if (path.endsWith('.toml') && object(raw) && raw.hooks === undefined)
            return;
        accept(raw, path, kind, env);
    };
    const ownDir = hooksConfigDir(options);
    const ownDirExists = await exists(ownDir);
    if (ownDirExists) {
        const ownFiles = (await readdir(ownDir, { withFileTypes: true }))
            .filter(entry => entry.isFile() && /\.(?:json|toml)$/i.test(entry.name))
            .sort((left, right) => left.name.localeCompare(right.name));
        for (const entry of ownFiles)
            await read(join(ownDir, entry.name), {}, false, 'dsh');
        if (inspect && !added.has(join(ownDir, 'hooks.json')))
            sourceOf(join(ownDir, 'hooks.json'), 'dsh').missing = true;
    }
    if (options.discover !== false) {
        const home = resolve(expandHome(options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')));
        await read(join(home, 'hooks.json'), {}, false, 'user');
        await read(join(home, 'config.toml'), {}, false, 'user');
        const root = await projectRoot(cwd);
        const dirs = [];
        let at = resolve(cwd);
        for (;;) {
            dirs.unshift(at);
            if (at === root || dirname(at) === at)
                break;
            at = dirname(at);
        }
        for (const dir of dirs) {
            await read(join(dir, '.codex', 'hooks.json'), {}, false, 'project');
            await read(join(dir, '.codex', 'config.toml'), {}, false, 'project');
        }
        if (inspect && !sources.some(source => source.kind === 'user'))
            sourceOf(join(home, 'hooks.json'), 'user').missing = true;
    }
    for (const file of options.configPaths ?? [])
        await read(isAbsolute(file) ? file : resolve(cwd, file), {}, true);
    for (const plugin of options.pluginRoots ?? []) {
        let pluginManifest = resolve(expandHome(plugin), 'plugin.json');
        try {
            const root = await realpath(resolve(expandHome(plugin)));
            const manifestPath = await exists(join(root, 'plugin.json')) ? join(root, 'plugin.json') : join(root, '.codex-plugin', 'plugin.json');
            pluginManifest = manifestPath;
            const text = await record(manifestPath);
            const manifest = text === undefined ? {} : JSON.parse(text);
            let declared;
            if (object(manifest)) {
                const ext = object(manifest.extensions) ? manifest.extensions['com.openai'] : undefined;
                declared = object(ext) ? ext.hooks : undefined;
                if (declared === undefined)
                    declared = manifest.hooks;
            }
            const data = join(resolve(expandHome(options.pluginDataRoot ?? join(homedir(), '.dsh', 'hooks-data'))), sha(root).slice(0, 24));
            const env = { PLUGIN_ROOT: root, PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data };
            const entries = declared === undefined ? ['./hooks/hooks.json'] : Array.isArray(declared) ? declared : [declared];
            for (const [entryIndex, entry] of entries.entries()) {
                if (typeof entry === 'string') {
                    if (!entry.startsWith('./'))
                        throw new Error(`${manifestPath}: hook paths must start with ./`);
                    const file = resolve(root, entry);
                    const rel = relative(root, file);
                    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
                        throw new Error('plugin hook path escapes root');
                    if (await exists(file)) {
                        const actual = relative(root, await realpath(file));
                        if (actual === '..' || actual.startsWith(`..${sep}`) || isAbsolute(actual))
                            throw new Error('plugin hook symlink escapes root');
                    }
                    await read(file, env, declared !== undefined, 'plugin');
                }
                else {
                    accept(entry, manifestPath, 'plugin', env, `inline:${entryIndex}`);
                }
            }
        }
        catch (error) {
            if (!inspect)
                throw error;
            const source = sourceOf(pluginManifest, 'plugin');
            source.issues.push(String(error));
            source.errors.push(String(error));
        }
    }
    // Track directly referenced script files. Imported modules/data are declared with watchPaths.
    const dependencies = new Map();
    for (const hook of hooks) {
        const files = [];
        dependencies.set(hook, files);
        const expanded = hook.command.replace(/\$\{(PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT)\}/g, (_, key) => hook.env[key] ?? '');
        const tokens = expanded.match(/"[^"\n]*"|'[^'\n]*'|[^\s]+/g) ?? [];
        for (const token of tokens) {
            const path = token.replace(/^["']|["']$/g, '');
            if (/\.(?:[cm]?[jt]s|py|sh|bash|ps1|cmd|bat)$/.test(path)) {
                const file = resolve(cwd, path);
                await record(file);
                files.push(file);
            }
        }
    }
    for (const path of options.watchPaths ?? [])
        await record(resolve(cwd, expandHome(path)));
    let disabled = [];
    try {
        const state = await record(controlsPath(options));
        if (state !== undefined) {
            const raw = JSON.parse(state);
            if (!object(raw) || raw.schema !== 'dsh-hooks/controls-v1' || !Array.isArray(raw.disabled) || raw.disabled.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))
                throw new Error('Invalid hooks controls file');
            disabled = [...new Set(raw.disabled)];
        }
    }
    catch (error) {
        if (!inspect)
            throw error;
        diagnostics.push(`Hooks controls unavailable: ${String(error)}`);
    }
    for (const source of sources)
        for (const hook of source.hooks)
            hook.enabled &&= !disabled.includes(hook.id);
    const sorted = (entries) => [...entries].sort(([a], [b]) => a.localeCompare(b));
    const occurrences = new Map();
    for (const hook of hooks) {
        const identity = hook.permissionId, ordinal = occurrences.get(identity) ?? 0;
        occurrences.set(identity, ordinal + 1);
        hook.permissionId = sha(JSON.stringify([identity, ordinal]));
        const files = [...new Set([...(dependencies.get(hook) ?? []), ...(options.watchPaths ?? []).map(path => resolve(cwd, expandHome(path)))])].sort();
        hook.version = sha(JSON.stringify({ event: hook.event, command: hook.command, matcher: hook.matcher, env: hook.env,
            source: targets.get(hook.source) ?? hook.source, async: hook.async, timeout: hook.timeout ?? (options.defaultTimeoutMs ?? 600_000) / 1000,
            limit: hook.additionalContextLimit, shell: platform, output: options.maxOutputBytes ?? 1_048_576,
            files: files.map(file => [file, targets.get(file), content.get(file)]) }));
        const view = sources.flatMap(source => source.hooks).find(view => view.id === hook.id);
        hook.legacyControlId = hook.id;
        hook.id = hook.permissionId;
        if (view) {
            view.id = hook.id;
            view.permissionId = hook.permissionId;
            view.version = hook.version;
            view.enabled &&= !disabled.includes(hook.id);
        }
    }
    const fingerprint = sha(JSON.stringify({ content: sorted(content), targets: sorted(targets) }));
    return { hooks: hooks.filter(hook => !disabled.includes(hook.id) && !disabled.includes(hook.legacyControlId)), allHooks: hooks, diagnostics, fingerprint, files: [...content.keys()], sources, disabled };
}
//# sourceMappingURL=config.js.map
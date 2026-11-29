// SPDX-License-Identifier: GPL-2.0-or-later
// Installs the pods engine for the current user from its published release,
// without an administrator password:
//
//   gjs -m install.js                  install, or update, and start the engine
//   gjs -m install.js --uninstall      stop it and remove it
//   gjs -m install.js --release FILE   another release than RELEASE below
//                                      (a JSON file of the same shape)
//
//   1. download the release archive for this machine (x86_64 or aarch64),
//      whose URL, size and SHA-256 are in RELEASE;
//   2. check its SHA-256 against that value, and stop at the first difference;
//   3. unpack it with tar in ~/.cache/pods;
//   4. copy podsd (and podsctl) to ~/.local/lib/pods, the systemd user unit to
//      ~/.config/systemd/user and the D-Bus activation file to
//      ~/.local/share/dbus-1/services;
//   5. systemd daemon-reload, the bus's ReloadConfig, then RestartUnit.
//
// The same paths as install-local.sh: either removes what the other
// installed. The engine's settings (~/.config/pods) are never touched.
//
// Also a module: imported, it runs nothing and exports what the command line
// uses (the extension's tools/test-model.js checks it that way).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';

// The release this script installs: make-release.sh prints the entry of each
// architecture.
export const RELEASE = {
    version: '0.1.0',
    assets: {
        x86_64: {
            url: 'https://github.com/d101c/pods/releases/download/engine-0.1.0/pods-engine-0.1.0-x86_64.tar.gz',
            size: 3961875,
            sha256: '5655c4ca2867030e52ded338e60ff994786fc2d5640e00bd5420b4f94f92bfdb',
        },
    },
};

const BUS_NAME = 'io.github.d101c.Pods';
export const UNIT = 'pods-engine.service';
const BUS_FILE = `${BUS_NAME}.service`;
const BINARIES = ['podsd', 'podsctl'];
const SYSTEMD = 'org.freedesktop.systemd1';
const SYSTEMD_PATH = '/org/freedesktop/systemd1';
const SYSTEMD_MANAGER = 'org.freedesktop.systemd1.Manager';
// How long the engine may take to own its name once started.
const START_TIMEOUT_MS = 15000;
const STOP_TIMEOUT_MS = 5000;
const CHUNK = 64 * 1024;

// ELF e_machine of the two architectures the engine is built for.
const MACHINES = {62: 'x86_64', 183: 'aarch64'};

export class InstallError extends Error {
    // code: 'unsupported', 'download', 'checksum', 'archive', 'files',
    // 'start'
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

export function paths() {
    return {
        lib: GLib.build_filenamev([GLib.get_home_dir(), '.local', 'lib', 'pods']),
        units: GLib.build_filenamev([GLib.get_user_config_dir(), 'systemd', 'user']),
        services: GLib.build_filenamev([GLib.get_user_data_dir(), 'dbus-1', 'services']),
        cache: GLib.build_filenamev([GLib.get_user_cache_dir(), 'pods']),
    };
}

// The architecture of this computer's programs: that of the process itself,
// read from its ELF header ('x86_64', 'aarch64' or null).
export function machine() {
    try {
        const stream = Gio.File.new_for_path('/proc/self/exe').read(null);
        const header = stream.read_bytes(20, null).toArray();
        stream.close(null);
        if (header.length === 20 && header[0] === 0x7f && header[1] === 0x45 &&
            header[2] === 0x4c && header[3] === 0x46)
            return MACHINES[header[18] | header[19] << 8] ?? null;
    } catch {
        // Fall back on the kernel's own word.
    }
    try {
        const [, bytes] = GLib.file_get_contents('/proc/sys/kernel/arch');
        const arch = new TextDecoder().decode(bytes).trim();
        return Object.values(MACHINES).includes(arch) ? arch : null;
    } catch {
        return null;
    }
}

// A release written as JSON: {version, assets: {arch: {url, size, sha256}}}.
export function readRelease(path) {
    return JSON.parse(new TextDecoder().decode(readFile(path)));
}

// The archive for this machine, or null when there is none (yet).
export function releaseAsset(release, arch = machine()) {
    const asset = arch ? release?.assets?.[arch] : null;
    if (!asset?.url || !/^[0-9a-f]{64}$/.test(asset.sha256 ?? '') || !(asset.size > 0))
        return null;
    return {version: release.version, arch, ...asset};
}

// Only HTTPS, or plain HTTP to this very computer (the test bench).
function allowedUrl(url) {
    const uri = GLib.Uri.parse(url, GLib.UriFlags.NONE);
    const scheme = uri.get_scheme();
    return scheme === 'https' ||
        (scheme === 'http' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(uri.get_host()));
}

function exists(path) {
    return GLib.file_test(path, GLib.FileTest.EXISTS);
}

// The engine's program is where this script (or install-local.sh) puts it.
export function isInstalled() {
    return exists(GLib.build_filenamev([paths().lib, 'podsd']));
}

function promise(object, start, finish, ...args) {
    return new Promise((resolve, reject) => {
        object[start](...args, (source, result) => {
            try {
                resolve(source[finish](result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

function busCall(name, path, iface, method, params, replyType) {
    return promise(Gio.DBus.session, 'call', 'call_finish', name, path, iface, method, params,
        replyType ? new GLib.VariantType(replyType) : null, Gio.DBusCallFlags.NONE, -1, null)
        .then(reply => reply?.deepUnpack());
}

function busDaemon(method, params = null, replyType = null) {
    return busCall('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
        method, params, replyType);
}

async function hasOwner(name) {
    const [owned] = await busDaemon('NameHasOwner', new GLib.Variant('(s)', [name]), '(b)');
    return owned;
}

// Resolves once `name` has an owner (appear) or none (vanish), false after
// timeoutMs.
function waitForName(name, appear, timeoutMs) {
    return new Promise(resolve => {
        let watchId = 0;
        let timeoutId = 0;
        const done = result => {
            if (!watchId)
                return;
            Gio.bus_unwatch_name(watchId);
            watchId = 0;
            if (timeoutId)
                GLib.source_remove(timeoutId);
            timeoutId = 0;
            resolve(result);
        };
        // The watcher answers from the main loop, never from inside this call.
        watchId = Gio.bus_watch_name_on_connection(Gio.DBus.session, name,
            Gio.BusNameWatcherFlags.NONE,
            () => appear && done(true),
            () => !appear && done(true));
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            timeoutId = 0;
            done(false);
            return GLib.SOURCE_REMOVE;
        });
    });
}

function systemd(method, params = null, replyType = null) {
    return busCall(SYSTEMD, SYSTEMD_PATH, SYSTEMD_MANAGER, method, params, replyType);
}

// Deletes a file or a directory with everything in it; nothing if absent.
function removeTree(path) {
    const file = Gio.File.new_for_path(path);
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (type === Gio.FileType.UNKNOWN)
        return;
    if (type === Gio.FileType.DIRECTORY) {
        const children = file.enumerate_children('standard::name',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info; (info = children.next_file(null));)
            removeTree(GLib.build_filenamev([path, info.get_name()]));
        children.close(null);
    }
    file.delete(null);
}

function removeFile(path) {
    try {
        Gio.File.new_for_path(path).delete(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            throw e;
    }
}

// Writes `contents` next to `path`, then renames it over `path`: a running
// engine keeps its old program until it restarts.
function replaceFile(path, contents, mode) {
    const tmp = `${path}.new`;
    GLib.file_set_contents(tmp, contents);
    GLib.chmod(tmp, mode);
    Gio.File.new_for_path(tmp).move(Gio.File.new_for_path(path), Gio.FileCopyFlags.OVERWRITE, null, null);
}

function readFile(path) {
    return GLib.file_get_contents(path)[1];
}

export class EngineInstaller {
    // asset: releaseAsset(); progress({step, done, total}) with step one of
    // 'download', 'verify', 'extract', 'install', 'start'.
    constructor(asset, progress = () => {}) {
        this._asset = asset;
        this._progress = progress;
        this._session = null;
    }

    async install() {
        const asset = this._asset;
        if (!asset)
            throw new InstallError('unsupported', 'No engine release for this computer');
        if (!allowedUrl(asset.url))
            throw new InstallError('download', `Not a secure address: ${asset.url}`);
        const p = paths();
        GLib.mkdir_with_parents(p.cache, 0o700);
        const archive = GLib.build_filenamev([p.cache, GLib.path_get_basename(GLib.Uri.parse(asset.url, GLib.UriFlags.NONE).get_path())]);
        const staging = GLib.build_filenamev([p.cache, `engine-${asset.arch}`]);
        try {
            const sha256 = await this._download(asset, archive);
            this._progress({step: 'verify', done: asset.size, total: asset.size});
            if (sha256 !== asset.sha256)
                throw new InstallError('checksum', `The download does not match: SHA-256 ${sha256}`);

            this._progress({step: 'extract'});
            removeTree(staging);
            await this._extract(archive, staging);
            const files = this._findFiles(staging);

            this._progress({step: 'install'});
            this._installFiles(files, p);

            this._progress({step: 'start'});
            await this._start();
        } finally {
            try {
                removeFile(archive);
                removeTree(staging);
            } catch (e) {
                console.warn(`pods: cannot clean ${p.cache}: ${e.message}`);
            }
        }
    }

    // Stops the engine and removes what install() added. Resolves to whether
    // the engine stopped (false: it runs until the session ends).
    async uninstall() {
        const p = paths();
        // The bus forgets the engine before it stops: whoever watches its name
        // then finds that nothing can start it again.
        removeFile(GLib.build_filenamev([p.services, BUS_FILE]));
        await busDaemon('ReloadConfig').catch(e => console.warn(`pods: ReloadConfig: ${e.message}`));
        let stopped = true;
        if (await hasOwner(SYSTEMD).catch(() => false)) {
            await systemd('StopUnit', new GLib.Variant('(ss)', [UNIT, 'replace']), '(o)')
                .catch(e => console.warn(`pods: StopUnit: ${e.message}`));
        }
        if (await hasOwner(BUS_NAME).catch(() => false))
            stopped = await waitForName(BUS_NAME, false, STOP_TIMEOUT_MS);

        for (const name of BINARIES)
            removeFile(GLib.build_filenamev([p.lib, name]));
        try {
            Gio.File.new_for_path(p.lib).delete(null);
        } catch {
            // Not empty (files of someone else) or already gone: leave it.
        }
        removeFile(GLib.build_filenamev([p.units, UNIT]));
        await this._reload();
        return stopped;
    }

    async _download(asset, dest) {
        this._session ??= new Soup.Session({user_agent: 'pods-engine-install', timeout: 60});
        const message = Soup.Message.new('GET', asset.url);
        let input;
        try {
            input = await promise(this._session, 'send_async', 'send_finish', message,
                GLib.PRIORITY_DEFAULT, null);
        } catch (e) {
            throw new InstallError('download', e.message);
        }
        if (message.get_status() !== Soup.Status.OK) {
            input.close(null);
            throw new InstallError('download', `HTTP ${message.get_status()} ${message.get_reason_phrase() ?? ''}`.trim());
        }
        const output = Gio.File.new_for_path(dest).replace(null, false,
            Gio.FileCreateFlags.PRIVATE | Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        const checksum = new GLib.Checksum(GLib.ChecksumType.SHA256);
        let done = 0;
        this._progress({step: 'download', done, total: asset.size});
        try {
            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const bytes = await promise(input, 'read_bytes_async', 'read_bytes_finish',
                    CHUNK, GLib.PRIORITY_DEFAULT, null);
                const size = bytes.get_size();
                if (size === 0)
                    break;
                done += size;
                // Never more than announced: a longer file is not ours.
                if (done > asset.size)
                    throw new InstallError('checksum', `The download is larger than ${asset.size} bytes`);
                checksum.update(bytes.toArray());
                output.write_bytes(bytes, null);
                this._progress({step: 'download', done, total: asset.size});
            }
        } catch (e) {
            if (e instanceof InstallError)
                throw e;
            throw new InstallError('download', e.message);
        } finally {
            output.close(null);
            input.close(null);
        }
        return checksum.get_string();
    }

    async _extract(archive, dir) {
        GLib.mkdir_with_parents(dir, 0o700);
        let errors;
        let tar;
        try {
            tar = Gio.Subprocess.new(['tar', '-xzf', archive, '-C', dir, '--no-same-owner'],
                Gio.SubprocessFlags.STDERR_PIPE);
            [, errors] = await promise(tar, 'communicate_utf8_async', 'communicate_utf8_finish', null, null);
        } catch (e) {
            throw new InstallError('archive', e.message);
        }
        if (!tar.get_successful())
            throw new InstallError('archive', errors.trim() || 'tar could not unpack the archive');
    }

    // The engine's files in the unpacked archive: at its root, or in its one
    // folder (pods-engine-<version>-<arch>/).
    _findFiles(staging) {
        let root = staging;
        if (!exists(GLib.build_filenamev([root, 'podsd']))) {
            const children = Gio.File.new_for_path(staging).enumerate_children('standard::name,standard::type',
                Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
            const dirs = [];
            for (let info; (info = children.next_file(null));) {
                if (info.get_file_type() === Gio.FileType.DIRECTORY)
                    dirs.push(info.get_name());
            }
            children.close(null);
            if (dirs.length === 1)
                root = GLib.build_filenamev([staging, dirs[0]]);
        }
        const file = name => GLib.build_filenamev([root, name]);
        const regular = path => Gio.File.new_for_path(path)
            .query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) === Gio.FileType.REGULAR;
        for (const name of ['podsd', UNIT, BUS_FILE]) {
            if (!regular(file(name)))
                throw new InstallError('archive', `${name} is missing from the archive`);
        }
        return {
            binaries: BINARIES.map(name => [name, file(name)]).filter(([, path]) => regular(path)),
            unit: file(UNIT),
            service: file(BUS_FILE),
        };
    }

    _installFiles(files, p) {
        try {
            for (const dir of [p.lib, p.units, p.services])
                GLib.mkdir_with_parents(dir, 0o755);
            for (const [name, path] of files.binaries)
                replaceFile(GLib.build_filenamev([p.lib, name]), readFile(path), 0o755);
            replaceFile(GLib.build_filenamev([p.units, UNIT]), readFile(files.unit), 0o644);
            const podsd = GLib.build_filenamev([p.lib, 'podsd']);
            const service = new TextDecoder().decode(readFile(files.service)).replaceAll('@PODSD@', podsd);
            replaceFile(GLib.build_filenamev([p.services, BUS_FILE]), service, 0o644);
        } catch (e) {
            throw new InstallError('files', e.message);
        }
    }

    // systemd and the bus read their files again.
    async _reload() {
        if (await hasOwner(SYSTEMD).catch(() => false))
            await systemd('Reload').catch(e => console.warn(`pods: systemd Reload: ${e.message}`));
        await busDaemon('ReloadConfig').catch(e => console.warn(`pods: ReloadConfig: ${e.message}`));
    }

    async _start() {
        await this._reload();
        const appeared = waitForName(BUS_NAME, true, START_TIMEOUT_MS);
        try {
            if (await hasOwner(SYSTEMD).catch(() => false)) {
                // A running engine (installed before) restarts on the new program.
                await systemd('RestartUnit', new GLib.Variant('(ss)', [UNIT, 'replace']), '(o)');
            } else {
                // No systemd user manager: the bus starts the engine itself.
                await busDaemon('StartServiceByName', new GLib.Variant('(su)', [BUS_NAME, 0]), '(u)');
            }
        } catch (e) {
            throw new InstallError('start', e.message);
        }
        if (!await appeared)
            throw new InstallError('start', 'The engine did not start');
    }
}

function usage() {
    print('usage: gjs -m install.js [--uninstall] [--release FILE]');
}

async function main(args) {
    let release = RELEASE;
    let uninstall = false;
    while (args.length) {
        const arg = args.shift();
        if (arg === '--uninstall') {
            uninstall = true;
        } else if (arg === '--release' && args.length) {
            release = readRelease(args.shift());
        } else {
            usage();
            return arg === '--help' ? 0 : 2;
        }
    }

    if (uninstall) {
        const stopped = await new EngineInstaller(null).uninstall();
        print(stopped ? 'The pods engine is removed. Its settings stay in ~/.config/pods.'
            : 'The pods engine is removed; it runs until you log out. Its settings stay in ~/.config/pods.');
        return 0;
    }

    const asset = releaseAsset(release);
    if (!asset)
        throw new InstallError('unsupported', `No pods engine is published for this computer (${machine() ?? 'unknown architecture'}). To build it, see engine/README.md.`);
    const steps = {
        download: `Downloading the pods engine ${asset.version} (${asset.arch}) from ${GLib.Uri.parse(asset.url, GLib.UriFlags.NONE).get_host()}…`,
        verify: 'Checking the download…',
        install: `Installing in ${paths().lib}…`,
        start: 'Starting the engine…',
    };
    let last = '';
    await new EngineInstaller(asset, ({step}) => {
        if (step !== last && steps[step])
            print(steps[step]);
        last = step;
    }).install();
    print(`The pods engine ${asset.version} is installed and running.`);
    return 0;
}

// Run as a program, not imported.
if (GLib.filename_from_uri(import.meta.url)[0] === System.programPath) {
    const loop = new GLib.MainLoop(null, false);
    let status = 1;
    main([...ARGV]).then(code => {
        status = code;
    }, e => {
        printerr(`pods: ${e.message}`);
    }).finally(() => loop.quit());
    loop.run();
    System.exit(status);
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
    const out = { stDir: '', userHandle: 'default-user', mode: 'link' };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--copy') out.mode = 'copy';
        else if (arg === '--link') out.mode = 'link';
        else if (arg === '--user' && argv[i + 1]) out.userHandle = argv[++i];
        else if (arg === '--st-dir' && argv[i + 1]) out.stDir = argv[++i];
        else if (!arg.startsWith('-') && !out.stDir) out.stDir = arg;
    }
    return out;
}

function copyDirRecursive(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) copyDirRecursive(s, d);
        else fs.copyFileSync(s, d);
    }
}

function installTarget(srcDir, dstPath, mode) {
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    if (fs.existsSync(dstPath) || fs.lstatSync(dstPath, { throwIfNoEntry: false })) {
        fs.rmSync(dstPath, { recursive: true, force: true });
    }
    if (mode === 'link') {
        const relTarget = path.relative(path.dirname(dstPath), srcDir);
        fs.symlinkSync(relTarget, dstPath, 'dir');
        console.log(`Linked ${dstPath} -> ${relTarget}`);
    } else {
        copyDirRecursive(srcDir, dstPath);
        console.log(`Copied ${srcDir} -> ${dstPath}`);
    }
}

const { stDir, userHandle, mode } = parseArgs(process.argv.slice(2));
if (!stDir) {
    console.error('Usage: npm run install:st -- <path-to-SillyTavern> [--link|--copy] [--user default-user]');
    process.exit(1);
}

const absStDir = path.resolve(stDir);
if (!fs.existsSync(path.join(absStDir, 'server.js'))) {
    console.error(`Error: ${absStDir} does not look like a SillyTavern root directory (server.js not found).`);
    process.exit(1);
}

installTarget(
    path.join(repoRoot, 'server-plugin'),
    path.join(absStDir, 'plugins', 'rp-studio-bridge'),
    mode,
);
installTarget(
    path.join(repoRoot, 'extension'),
    path.join(absStDir, 'data', userHandle, 'extensions', 'rp-studio'),
    mode,
);

console.log('Done! Enable server plugins (`enableServerPlugins: true` in config.yaml) and restart SillyTavern.');

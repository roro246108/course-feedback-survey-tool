// Builds the deployment package for the Analytics Lambda ONLY.
// Replaces Lab 6's "npm run zip" without changing backend/package.json.
//
//   cd backend
//   node analytics-reporting/lambda/floci/build-package.js            -> build + zip
//   node analytics-reporting/lambda/floci/build-package.js --dry-run  -> list only
//
// How it works:
//   It loads the Lambda entry (handler.js if present, otherwise app.js) and records
//   every file Node actually loaded. Only those project files, plus the npm packages
//   they use, go into the zip. No .env, no tests, no other service's routes.
//   The zip keeps the backend/ folder layout, so the existing relative requires
//   (for example ../../shared/middleware/...) keep working inside Lambda.
//
// Output (ignored by .gitignore through the "dist" rule):
//   analytics-reporting/lambda/dist/package/          staged files
//   analytics-reporting/lambda/dist/analytics-lambda.zip

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LAMBDA_DIR = path.resolve(__dirname, '..');
const BACKEND = path.resolve(LAMBDA_DIR, '../..');
const DIST = path.join(LAMBDA_DIR, 'dist');
const STAGE = path.join(DIST, 'package');
const ZIP = path.join(DIST, 'analytics-lambda.zip');
const DRY_RUN = process.argv.includes('--dry-run');

const handlerFile = path.join(LAMBDA_DIR, 'handler.js');
const hasHandler = fs.existsSync(handlerFile);
const entry = hasHandler ? handlerFile : path.join(LAMBDA_DIR, 'app.js');

// Load the entry and collect what it needs.
require(entry);

const toPosix = p => p.split(path.sep).join('/');
const backendPosix = toPosix(BACKEND) + '/';
const nodeModulesPosix = backendPosix + 'node_modules/';

const projectFiles = new Set();
const packages = new Set();

for (const loaded of Object.keys(require.cache)) {
    const file = toPosix(loaded);
    if (file.startsWith(nodeModulesPosix)) {
        const parts = file.slice(nodeModulesPosix.length).split('/');
        packages.add(parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]);
    } else if (file.startsWith(backendPosix)) {
        const relative = file.slice(backendPosix.length);
        if (!relative.startsWith('analytics-reporting/lambda/floci/')) projectFiles.add(relative);
    }
}

const sortedFiles = [...projectFiles].sort();
const sortedPackages = [...packages].sort();

// Safety: never package secrets.
for (const f of sortedFiles) {
    if (/(^|\/)\.env($|\.)/.test(f) && !f.endsWith('.env.example')) {
        throw new Error(`Refusing to package a secrets file: ${f}`);
    }
}

console.log(`Entry: ${toPosix(path.relative(BACKEND, entry))}${hasHandler ? '' : '  (handler.js not created yet: package is NOT deployable)'}`);
console.log(`Project files (${sortedFiles.length}):\n  ${sortedFiles.join('\n  ')}`);
console.log(`npm packages (${sortedPackages.length}): ${sortedPackages.join(', ')}`);

if (DRY_RUN) {
    console.log('\nDry run: nothing was written.');
    process.exit(0);
}

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });

for (const relative of sortedFiles) {
    const target = path.join(STAGE, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(BACKEND, relative), target);
}
for (const pkg of sortedPackages) {
    fs.cpSync(path.join(BACKEND, 'node_modules', pkg), path.join(STAGE, 'node_modules', pkg), { recursive: true });
}

// Zip. Windows 10+ ships bsdtar (System32\tar.exe), which writes .zip with -a.
// On macOS/Linux the standard "zip" tool is used.
if (process.platform === 'win32') {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-a', '-c', '-f', ZIP, '-C', STAGE, '.'], { stdio: 'inherit' });
} else {
    execFileSync('zip', ['-qr', ZIP, '.'], { cwd: STAGE, stdio: 'inherit' });
}

const sizeMb = (fs.statSync(ZIP).size / (1024 * 1024)).toFixed(2);
console.log(`\nCreated ${toPosix(path.relative(BACKEND, ZIP))} (${sizeMb} MB). .env is NOT included.`);
if (!hasHandler) {
    console.log('WARNING: handler.js does not exist yet. Do not deploy this package (see README.md).');
}

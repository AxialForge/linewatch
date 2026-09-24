#!/usr/bin/env node
'use strict';
// Build the server package: dist/linewatch-server-<version>.tar.gz plus a versionless copy and a
// .sha256 file. Contains exactly what the Pi runs (core, renderer, server, installer, docs); no
// dependencies at all.
//
//   node tools/pack-server.js
//
// CI runs this on every tag and attaches the three files to the GitHub Release; server/install.sh
// downloads and verifies them.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-pack-'));
const top = path.join(stage, 'linewatch-server');
const dist = path.join(root, 'dist');
fs.mkdirSync(dist, { recursive: true });

const copy = (rel, dest = rel) => fs.cpSync(path.join(root, rel), path.join(top, dest), { recursive: true, filter: (src) => !/[\\/](\.git|node_modules|\.devdata)([\\/]|$)/.test(src) });
copy('src'); copy('server'); copy('LICENSE'); copy('CHANGELOG.md');
copy('docs/RASPBERRY-PI.md', 'README.md');
fs.writeFileSync(path.join(top, 'package.json'), JSON.stringify({ name: 'linewatch-server', version: pkg.version, description: 'Linewatch web server (Raspberry Pi / Linux)', license: pkg.license, private: true, engines: pkg.engines, scripts: { start: 'node src/server/server.js' } }, null, 2) + '\n');

const named = path.join(dist, `linewatch-server-${pkg.version}.tar.gz`);
// tar runs inside the staging folder with a relative output name: GNU tar on Windows reads "C:" as a remote host.
execFileSync('tar', ['-czf', 'pkg.tar.gz', 'linewatch-server'], { cwd: stage });
fs.copyFileSync(path.join(stage, 'pkg.tar.gz'), named);
fs.copyFileSync(named, path.join(dist, 'linewatch-server.tar.gz'));
const sha = crypto.createHash('sha256').update(fs.readFileSync(named)).digest('hex');
fs.writeFileSync(path.join(dist, 'linewatch-server.tar.gz.sha256'), `${sha}  linewatch-server.tar.gz\n`);
fs.rmSync(stage, { recursive: true, force: true });
console.log(`${path.relative(root, named)}  ${(fs.statSync(named).size / 1024).toFixed(0)} kB  sha256 ${sha.slice(0, 12)}…`);

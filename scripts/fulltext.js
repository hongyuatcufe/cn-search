#!/usr/bin/env node

const { spawnSync } = require('child_process');
const path = require('path');

const searchScript = path.join(__dirname, 'search.js');
const args = ['--stage', 'fulltext', ...process.argv.slice(2)];
const r = spawnSync('node', [searchScript, ...args], { stdio: 'inherit' });
process.exit(r.status ?? 1);

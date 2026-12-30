#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] || '.');
const connector = path.join(root, 'node_modules/nightscout-connect');
const manifest = JSON.parse(fs.readFileSync(path.join(connector, 'package.json'), 'utf8'));
if (manifest.version !== '0.0.13') throw new Error('Unreviewed connector version');
const sources = JSON.parse(fs.readFileSync(path.join(here, 'runtime-profile/connect-sources.json'), 'utf8'));
function prefix(target) {
  const helper = path.relative(path.dirname(target), path.join(connector, 'diabetes-safe-console.js')).split(path.sep).join('/');
  return `const console = require(${JSON.stringify(helper.startsWith('.') ? helper : './' + helper)});\n`;
}
const pending = [];
const actorOriginal = 'var actor = interpret(things);';
const actorSafe = 'var actor = interpret(things, { logger: console.log });';
const dexcomClient = 'var http = axios.create({ baseURL, headers: default_headers });';
const dexcomBounded = dexcomClient + '\n  require("../../diabetes-dexcom-deadline.js")(http);';
const cycleDelay = 'var duration = config.delay_per_frame_error(context.frames_missing);';
const cycleBounded = cycleDelay + '\n        if (config.name === "DexcomShare") duration = Math.min(duration, 150_000);';
for (const [name, expected] of Object.entries(sources)) {
  const target = path.join(connector, name);
  let content = fs.readFileSync(target);
  if (createHash('sha256').update(content).digest('hex') !== expected) {
    const header = Buffer.from(prefix(target));
    if (!content.subarray(0, header.length).equals(header)) {
      throw new Error('Connector logging source mismatch');
    }
    content = content.subarray(header.length);
    if (name === 'index.js') content = Buffer.from(content.toString().replace(actorSafe, actorOriginal));
    if (name === 'lib/machines/cycle.js') content = Buffer.from(content.toString().replace(cycleBounded, cycleDelay));
    if (name === 'lib/sources/dexcomshare.js') content = Buffer.from(content.toString().replace(dexcomBounded, dexcomClient));
    if (createHash('sha256').update(content).digest('hex') !== expected) throw new Error('Connector logging source mismatch');
  } else {
  }
  let output = content.toString();
  if (name === 'index.js') {
    if (!output.includes(actorOriginal)) throw new Error('Connector actor source mismatch');
    output = output.replace(actorOriginal, actorSafe);
  }
  if (name === 'lib/sources/dexcomshare.js') {
    if (!output.includes(dexcomClient)) throw new Error('Dexcom client source mismatch');
    output = output.replace(dexcomClient, dexcomBounded);
  }
  if (name === 'lib/machines/cycle.js') {
    if (!output.includes(cycleDelay)) throw new Error('Connector cycle source mismatch');
    output = output.replace(cycleDelay, cycleBounded);
  }
  pending.push([target, prefix(target) + output]);
}
for (const [target, output] of pending) {
  fs.writeFileSync(target, output);
}
fs.copyFileSync(path.join(here, 'compat/safe-console.cjs'), path.join(connector, 'diabetes-safe-console.js'));
fs.copyFileSync(path.join(here, 'compat/dexcom-deadline.cjs'), path.join(connector, 'diabetes-dexcom-deadline.js'));
console.log('Nightscout connector logging and Dexcom request deadline installed');

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(process.argv[2] || '.');
const profile = path.join(here, 'runtime-profile');
const upstream = JSON.parse(fs.readFileSync(path.join(profile, 'upstream.json'), 'utf8'));
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target, encoding: 'utf8' }).trim();
if (head !== upstream.commit) throw new Error('Nightscout upstream commit mismatch');
for (const [name, expected] of Object.entries(upstream.files)) {
  const bytes = fs.readFileSync(path.join(target, name));
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Nightscout upstream source mismatch');
  }
}

const changes = {
  'lib/api/entries/index.js': [
    "const braces = require('braces');\nconst expand = braces.expand;",
    "const expand = require('../shared/expand-pattern');"
  ],
  'lib/server/app.js': [
    "  const swaggerUi = require('swagger-ui-express');\n  const swaggerUseSchema = schema => (...args) => swaggerUi.setup(schema)(...args);\n  const swaggerDocument = require('./swagger.json');\n  const swaggerDocumentApiV3 = require('../api3/swagger.json');\n\n  app.use('/api-docs', swaggerUi.serve, swaggerUseSchema(swaggerDocument));\n  app.use('/api3-docs', swaggerUi.serve, swaggerUseSchema(swaggerDocumentApiV3));\n\n  app.use('/swagger-ui-dist', (req, res) => {\n    res.redirect(307, '/api-docs');\n  });\n\n",
    ''
  ],
  'lib/server/loop.js': ["require('@parse/node-apn')", "require('./apn-token')"],
  'tests/loop-server.test.js': ["require('@parse/node-apn')", "require('../lib/server/apn-token')"],
  'tests/cache-objectid-compat.test.js': [
    [
      "      Object.keys(oid).should.have.length(0);\n      lodashIsEmpty(oid).should.equal(true);\n",
      "      // driver 7 ObjectId has enumerable keys, so the 5.x isEmpty quirk is gone\n      Object.keys(oid).length.should.be.above(0);\n      lodashIsEmpty(oid).should.equal(false);\n"
    ],
    [
      "      filterForAgeOLD([doc], ageLimit).should.have.length(0);\n",
      "      filterForAgeOLD([doc], ageLimit).should.have.length(1);\n"
    ]
  ],
  'tests/fixtures/benv-shim.js': [
    'setGlobal(name, activeEnv.window[name] || function noop () {});',
    "setGlobal(name, name === 'btoa' ? require('node:buffer').btoa : name === 'atob' ? require('node:buffer').atob : activeEnv.window[name] || function noop () {});"
  ]
};
for (const [name, change] of Object.entries(changes)) {
  const file = path.join(target, name);
  let source = fs.readFileSync(file, 'utf8');
  for (const [before, after] of Array.isArray(change[0]) ? change : [change]) {
    if (source.split(before).length !== 2) throw new Error('Nightscout patch does not match exactly once');
    source = source.replace(before, after);
  }
  fs.writeFileSync(file, source);
}
for (const [source, destination] of [
  ['apn-token.cjs', 'lib/server/apn-token.js'],
  ['expand-pattern.cjs', 'lib/api/shared/expand-pattern.js'],
  ['runtime-security-checks.cjs', 'tests/runtime-security.test.js']
]) fs.copyFileSync(path.join(here, 'compat', source), path.join(target, destination));
for (const name of ['package.json', 'package-lock.json']) {
  fs.copyFileSync(path.join(profile, name), path.join(target, name));
}
console.log('Nightscout runtime profile applied to verified upstream source');

#!/usr/bin/env node
'use strict';

/**
 * Scaffold a new Atrium plugin with explicit "none" data_policy defaults
 * and a _reference_capabilities catalog listing every supported capability.
 */

const fs = require('fs');
const path = require('path');
const { PLUGIN_ID_RE, REFERENCE_CAPABILITIES } = require('../lib/plugin_permissions');

function die(msg) {
  console.error(`create-plugin: ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let id = null;
  let parentDir = process.cwd();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dir') {
      parentDir = args[++i];
      if (!parentDir) die('--dir requires a path');
    } else if (!id) {
      id = args[i];
    } else {
      die(`unexpected argument: ${args[i]}`);
    }
  }
  if (!id) {
    die('usage: create-plugin.js <plugin-id> [--dir <parent-dir>]');
  }
  if (!PLUGIN_ID_RE.test(id)) {
    die(`plugin id must match ${PLUGIN_ID_RE}`);
  }
  return { id, destDir: path.resolve(parentDir, id) };
}

function toTitleCase(id) {
  return id
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function buildManifest(id) {
  return {
    id,
    name: toTitleCase(id),
    version: '0.1.0',
    host: 'host.js',
    repository: 'owner/repo',
    permissions: ['ui:dock'],
    data_policy: {
      egress: 'none',
      persistence: 'none',
      local_derived_signals: 'none',
    },
    _reference_capabilities: REFERENCE_CAPABILITIES,
  };
}

function createPluginScaffold(id, destDir) {
  if (fs.existsSync(destDir)) {
    throw new Error(`target directory already exists: ${destDir}`);
  }
  fs.mkdirSync(path.join(destDir, 'ui'), { recursive: true });

  const manifest = buildManifest(id);
  fs.writeFileSync(
    path.join(destDir, 'plugin.json'),
    JSON.stringify(manifest, null, 2) + '\n'
  );

  const hostJs = `'use strict';

async function activate(ctx) {
  await ctx.registerContribution({
    id: 'main',
    label: ${JSON.stringify(manifest.name)},
    sortKey: 100,
    content: { kind: 'servo', entry: 'ui/index.html' },
  });
}

async function deactivate(ctx) {
  if (ctx && typeof ctx.disposeAll === 'function') ctx.disposeAll();
}

module.exports = { activate, deactivate };
`;
  fs.writeFileSync(path.join(destDir, 'host.js'), hostJs);

  const indexHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${manifest.name}</title>
  <style>
    body {
      margin: 0;
      padding: 20px;
      color: var(--atrium-text, #eef2f0);
      font-family: var(--atrium-font-sans, sans-serif);
    }
    h1 { font-size: 16px; margin: 0 0 8px; }
    p { font-size: 13px; color: var(--atrium-text-muted, #9aa59f); margin: 0; }
  </style>
</head>
<body>
  <h1>${manifest.name}</h1>
  <p>Scaffolded with explicit data_policy defaults.</p>
</body>
</html>
`;
  fs.writeFileSync(path.join(destDir, 'ui', 'index.html'), indexHtml);
  return destDir;
}

if (require.main === module) {
  try {
    const { id, destDir } = parseArgs(process.argv);
    createPluginScaffold(id, destDir);
    console.log(`create-plugin: scaffolded ${id} at ${destDir}`);
    console.log('Review _reference_capabilities in plugin.json and declare any extra permissions or data_policy fields you need.');
  } catch (e) {
    die(e.message);
  }
}

module.exports = {
  buildManifest,
  createPluginScaffold,
};

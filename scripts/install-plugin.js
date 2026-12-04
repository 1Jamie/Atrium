#!/usr/bin/env node
'use strict';

const readline = require('readline');
const { pluginsDir, loadProfile, saveProfile, mirrorPluginResource } = require('../lib/profile');
const { describePermission } = require('../lib/plugin_permissions');
const { stagePluginSource, commitStagedPlugin } = require('../lib/plugin_installer');

function die(msg) {
  console.error(`install-plugin: ${msg}`);
  process.exit(1);
}

function parseCliArgs(argv) {
  let source = null;
  let yes = false;
  let includePrereleases = false;
  for (const a of argv) {
    if (a === '--yes' || a === '-y') {
      yes = true;
    } else if (a === '--prerelease') {
      includePrereleases = true;
    } else if (!source) {
      source = a;
    } else {
      die(`unexpected argument: ${a}`);
    }
  }
  if (!source) {
    die('usage: install-plugin.js <plugin-dir|plugin.zip|github-url> [--yes] [--prerelease]');
  }
  return { source, yes, includePrereleases };
}

function askLine(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function runInstallCli(argv) {
  const { source, yes, includePrereleases } = parseCliArgs(argv);
  const staged = await stagePluginSource(source, {
    includePrereleases,
    onProgress: (ev) => {
      if (ev && ev.message && ev.phase !== 'download') {
        console.log(`install-plugin: ${ev.message}`);
      }
    },
  });

  try {
    const { manifest, security } = staged;
    const dp = manifest.data_policy;
    console.log(`Plugin: ${manifest.name || manifest.id} (${manifest.id} v${manifest.version})`);
    console.log(
      `Data policy: egress=${Array.isArray(dp.egress) ? dp.egress.join(', ') : dp.egress}, persistence=${dp.persistence}, local_derived_signals=${Array.isArray(dp.local_derived_signals) ? dp.local_derived_signals.join(', ') : dp.local_derived_signals}`
    );

    let airgapAcknowledged = false;
    if (security.requiresConsent) {
      console.log('\nProtected permissions requested:');
      for (const permId of security.protectedPermissions) {
        const meta = describePermission(permId);
        console.log(`  - ${permId}: ${meta.description}`);
      }
      if (security.airgapViolation) {
        console.warn(`\nCRITICAL WARNING: ${security.warnings[0]}`);
      }

      if (yes) {
        airgapAcknowledged = !!security.airgapViolation;
      } else {
        if (!process.stdin.isTTY) {
          throw new Error('protected permissions require confirmation (re-run interactively or pass --yes)');
        }
        const ans = await askLine('\nAllow these permissions and install? [y/N] ');
        if (!/^y(?:es)?$/i.test(ans)) {
          console.log('install-plugin: cancelled');
          return;
        }
        if (security.airgapViolation) {
          const ack = await askLine('Type ALLOW to acknowledge the screen telemetry + egress warning: ');
          if (ack !== 'ALLOW') {
            console.log('install-plugin: cancelled (air-gap risk not acknowledged)');
            return;
          }
          airgapAcknowledged = true;
        }
      }
    }

    const profile = loadProfile();
    const dest = commitStagedPlugin(staged, {
      pluginsDir: pluginsDir(),
      profile,
      grantedPermissions: manifest.permissions,
      airgapAcknowledged,
    });
    saveProfile(profile, { immediate: true });
    mirrorPluginResource(manifest.id, dest);
    console.log(`install-plugin: ${manifest.id} -> ${dest}`);
  } finally {
    staged.cleanup();
  }
}

if (require.main === module) {
  runInstallCli(process.argv.slice(2)).catch((err) => {
    die(err.message || String(err));
  });
}

module.exports = { runInstallCli };

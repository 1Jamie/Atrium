'use strict';

const { execFile } = require('child_process');

function execCommand(execFileImpl, cmd, args, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      execFileImpl(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(String(stdout || ''));
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function parsePipeWirePlaying(rawJson, applicationId) {
  if (!rawJson) return false;
  let nodes;
  try {
    nodes = JSON.parse(rawJson);
  } catch (_) {
    return false;
  }
  if (!Array.isArray(nodes)) return false;

  const target = String(applicationId || '').trim().toLowerCase();
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    const props = node.info?.props || node.props || {};
    const mediaClass = String(props['media.class'] || '');
    if (!mediaClass.includes('Stream/Output/Audio')) continue;
    const state = String(node.info?.state || node.state || '').toLowerCase();
    if (state !== 'running') continue;

    const appId = String(props['application.id'] || '').toLowerCase();
    const appName = String(props['application.name'] || '').toLowerCase();
    const mediaName = String(props['media.name'] || '').toLowerCase();
    const nodeName = String(props['node.name'] || '').toLowerCase();

    if (!target) return true;
    if (
      appId === target ||
      appName === target ||
      nodeName === target ||
      appId.includes(target) ||
      mediaName.includes(target)
    ) {
      return true;
    }
    // In-process Servo GStreamer streams originate from the Atrium host process.
    if (
      (appName.includes('atrium') ||
        appName.includes('lotus') ||
        appName.includes('gstreamer') ||
        nodeName.includes('gstreamer') ||
        nodeName.includes('pulsesink')) &&
      target.startsWith('atrium.plugin.')
    ) {
      return true;
    }
  }
  return false;
}

async function checkMprisPlaying(execFileImpl) {
  const listOut = await execCommand(execFileImpl, 'gdbus', [
    'call',
    '--session',
    '--dest',
    'org.freedesktop.DBus',
    '--object-path',
    '/org/freedesktop/DBus',
    '--method',
    'org.freedesktop.DBus.ListNames',
  ]);
  if (!listOut) return false;
  const matches = listOut.match(/org\.mpris\.MediaPlayer2\.[A-Za-z0-9_.-]+/g) || [];
  for (const busName of matches) {
    const statusOut = await execCommand(execFileImpl, 'gdbus', [
      'call',
      '--session',
      '--dest',
      busName,
      '--object-path',
      '/org/mpris/MediaPlayer2',
      '--method',
      'org.freedesktop.DBus.Properties.Get',
      'org.mpris.MediaPlayer2.Player',
      'PlaybackStatus',
    ]);
    if (statusOut && /'Playing'|"Playing"/.test(statusOut)) {
      return true;
    }
  }
  return false;
}

/**
 * Generic stream playback state check via PipeWire (`pw-dump`) with MPRIS fallback.
 *
 * @param {string} applicationId
 * @param {{ execFileImpl?: Function }} [opts]
 * @returns {Promise<{ playing: boolean, source: 'pipewire' | 'mpris' | 'none' }>}
 */
async function isStreamPlaying(applicationId, opts = {}) {
  const execFileImpl = opts.execFileImpl || execFile;
  const pwOut = await execCommand(execFileImpl, 'pw-dump', []);
  if (parsePipeWirePlaying(pwOut, applicationId)) {
    return { playing: true, source: 'pipewire' };
  }
  if (await checkMprisPlaying(execFileImpl)) {
    return { playing: true, source: 'mpris' };
  }
  return { playing: false, source: 'none' };
}

module.exports = {
  isStreamPlaying,
  parsePipeWirePlaying,
};

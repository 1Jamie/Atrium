'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { isStreamPlaying, parsePipeWirePlaying } = require('../lib/audio_monitor');

describe('audio_monitor', () => {
  it('detects active PipeWire Stream/Output/Audio matching applicationId', () => {
    const pwJson = JSON.stringify([
      {
        id: 42,
        info: {
          state: 'running',
          props: {
            'media.class': 'Stream/Output/Audio',
            'application.id': 'atrium.plugin.a-youtube',
            'application.name': 'Chromium',
          },
        },
      },
      {
        id: 43,
        info: {
          state: 'paused',
          props: {
            'media.class': 'Stream/Output/Audio',
            'application.id': 'org.mozilla.firefox',
          },
        },
      },
    ]);

    assert.equal(parsePipeWirePlaying(pwJson, 'atrium.plugin.a-youtube'), true);
    assert.equal(parsePipeWirePlaying(pwJson, 'org.mozilla.firefox'), false);
  });

  it('falls back to MPRIS PlaybackStatus when PipeWire has no matching running stream', async () => {
    const execMock = (cmd, args, _opts, cb) => {
      if (cmd === 'pw-dump') return cb(null, '[]');
      if (cmd === 'gdbus' && args.includes('org.freedesktop.DBus.ListNames')) {
        return cb(null, "(['org.mpris.MediaPlayer2.chromium.instance1'],)");
      }
      if (cmd === 'gdbus' && args.includes('PlaybackStatus')) {
        return cb(null, "(<'Playing'>,)\n");
      }
      return cb(new Error('unexpected'));
    };
    const res = await isStreamPlaying('atrium.plugin.a-youtube', { execFileImpl: execMock });
    assert.deepEqual(res, { playing: true, source: 'mpris' });
  });
});

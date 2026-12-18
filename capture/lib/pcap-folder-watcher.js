'use strict';

const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const config = require('config');
const { normalizeVolumePath } = require('./volume-path');
const {
  getExpandedRecordingDirs,
  resolveExistingScanDirs,
  isRunningInDocker,
  ensureRecordingMountPointsInDocker
} = require('./rtpengine-recording-dirs');
const { walkPcapFiles } = require('./rtpengine-pcap-files');
const { processPcapPathsForRecording, callIdHintFromPcapPath } = require('./recording-ingest');
const activity = require('./pcap-ingest-activity');

let stopWatcher = null;
let lastLogger = null;

function watchOptions() {
  const w = config.has('recordings.watch') ? config.get('recordings.watch') : {};
  const pollEnv = String(process.env.CHOKIDAR_USEPOLLING || '') === '1';
  const pollOff = String(process.env.CHOKIDAR_USEPOLLING || '') === '0';
  let usePolling;
  if (pollEnv) usePolling = true;
  else if (pollOff || w.usePolling === false) usePolling = false;
  else usePolling = w.usePolling !== false;

  return {
    enabled: w.enabled !== false,
    debounceMs: Number(w.debounceMs) > 0 ? Number(w.debounceMs) : 1500,
    scanOnStartup: w.scanOnStartup !== false,
    stabilityMs: Number(w.stabilityMs) > 0 ? Number(w.stabilityMs) : 2000,
    usePolling
  };
}

function startPcapFolderWatcher(logger) {
  lastLogger = logger || lastLogger;
  let pool;
  try {
    pool = require('./db').getPool();
  } catch (e) {
    if (logger) logger.warn({ err: e.message }, 'PCAP folder watcher: database not ready');
    return () => {};
  }

  ensureRecordingMountPointsInDocker(logger);

  const inDocker = isRunningInDocker();
  if (logger) {
    logger.info(
      {
        inDocker,
        recordings: fs.existsSync('/recordings'),
        rtpengineTmp: fs.existsSync('/rtpengine-tmp'),
        rtpengineTmpPcaps: fs.existsSync('/rtpengine-tmp/pcaps')
      },
      'PCAP folder watcher: runtime path probe (after ensureRecordingMountPointsInDocker in container)'
    );
  }

  const opts = watchOptions();
  const expanded = getExpandedRecordingDirs().map((d) => normalizeVolumePath(d.trim()));
  const { dirs, fallbacks } = resolveExistingScanDirs(expanded, logger);

  if (!opts.enabled) {
    if (logger) logger.info('PCAP folder watcher: disabled (recordings.watch.enabled = false)');
    return () => {};
  }

  if (!expanded.length) {
    if (logger) logger.info('PCAP folder watcher: no expanded recording dirs (empty config / override)');
    activity.push({
      phase: 'watch_skipped',
      message: 'Folder watch not started: no directories to scan (check recordings.rtpengineRecordingDirs and GUI folder override).'
    });
    return () => {};
  }

  if (!dirs.length) {
    const sample = expanded.slice(0, 6).join(', ');
    const onWin =
      process.platform === 'win32'
        ? ' On Windows, Linux paths from config do not exist unless you use WSL/Docker. Set environment variable SIPREC_RTPENGINE_RECORDING_DIRS to semicolon-separated host folders (e.g. C:\\path\\to\\pcaps), or run the siprec service from this repo\'s docker-compose (rebuild after Dockerfile changes).'
        : '';
    const dockerHint = inDocker
      ? ' In-container: volume mounts may be missing from docker-compose (siprec-recordings:/recordings, rtpengine-tmp:/rtpengine-tmp). Recreate: docker compose up -d --force-recreate siprec'
      : '';
    const msg = `Folder watch not started: none of the configured paths (or their parent folders) exist on disk here (${sample}${expanded.length > 6 ? '…' : ''}). Run the siprec app in Docker with the same volume mounts as rtpengine (rtpengine-tmp → /rtpengine-tmp, siprec-recordings → /recordings).${onWin}${dockerHint}`;
    if (logger) logger.warn({ expanded, inDocker }, 'PCAP folder watcher: no paths exist on disk');
    activity.push({ phase: 'watch_skipped', message: msg });
    return () => {};
  }

  const pendingTimers = new Map();

  async function handlePcapFile(filePath) {
    const abs = normalizeVolumePath(path.resolve(filePath));
    if (!/\.pcap(ng)?$/i.test(abs)) return;

    try {
      fs.statSync(abs);
    } catch {
      return;
    }

    try {
      const stem = path.basename(abs, path.extname(abs)).slice(0, 100);
      const callId = callIdHintFromPcapPath(abs) || `watch-${stem}`;
      const notes = `Folder watcher import (${new Date().toISOString()})\nPCAP: ${abs}`;

      activity.push({
        phase: 'watch_trigger',
        callId,
        message: `Processing PCAP from folder watch: ${path.basename(abs)}`
      });

      await processPcapPathsForRecording({
        pool,
        pcapPaths: [abs],
        notes,
        callId,
        externalRef: null,
        logger
      });
    } catch (e) {
      if (logger) logger.error(e, 'PCAP folder watcher: process failed');
      activity.push({ phase: 'watch_error', message: String(e.message || e) });
    }
  }

  function scheduleHandle(filePath) {
    const abs = normalizeVolumePath(path.resolve(filePath));
    if (pendingTimers.has(abs)) clearTimeout(pendingTimers.get(abs));
    const t = setTimeout(() => {
      pendingTimers.delete(abs);
      handlePcapFile(abs).catch((err) => logger && logger.error(err, 'pcap watcher handle'));
    }, opts.debounceMs);
    pendingTimers.set(abs, t);
  }

  const watcher = chokidar.watch(dirs, {
    ignored: (p) => /(^|[\\/])node_modules([\\/]|$)/.test(p),
    persistent: true,
    ignoreInitial: true,
    depth: 25,
    usePolling: opts.usePolling,
    awaitWriteFinish: {
      stabilityThreshold: opts.stabilityMs,
      pollInterval: 200
    }
  });

  watcher.on('add', (p) => {
    if (/\.pcap(ng)?$/i.test(p)) scheduleHandle(p);
  });
  watcher.on('change', (p) => {
    if (/\.pcap(ng)?$/i.test(p)) scheduleHandle(p);
  });
  watcher.on('error', (err) => logger && logger.error(err, 'pcap folder watcher'));

  if (logger) {
    logger.info(
      { dirs, scanOnStartup: opts.scanOnStartup, usePolling: opts.usePolling },
      'PCAP folder watcher: started (usePolling helps Docker volume reliability)'
    );
  }
  const startMsg =
    fallbacks.length > 0
      ? `Monitoring ${dirs.join(', ')} for *.pcap (debounce ${opts.debounceMs} ms; leaf missing, using parent: ${fallbacks
          .map((f) => `${f.configured}→${f.scanned}`)
          .join('; ')})`
      : `Monitoring ${dirs.join(', ')} for *.pcap (debounce ${opts.debounceMs} ms)`;
  activity.push({
    phase: 'watch_started',
    message: startMsg
  });

  if (opts.scanOnStartup) {
    setTimeout(() => {
      try {
        let n = 0;
        for (const dir of dirs) {
          for (const f of walkPcapFiles(dir)) {
            scheduleHandle(f.full);
            n++;
          }
        }
        if (n && logger) logger.info({ files: n }, 'PCAP folder watcher: queued startup scan (all .pcap including tiny)');
      } catch (e) {
        if (logger) logger.warn(e, 'PCAP folder watcher: startup scan failed');
      }
    }, 2500);
  }

  const stop = async function stop() {
    pendingTimers.forEach((t) => clearTimeout(t));
    pendingTimers.clear();
    await watcher.close();
  };
  stopWatcher = stop;
  return stop;
}

async function restartPcapFolderWatcher(logger) {
  if (stopWatcher) {
    try {
      await stopWatcher();
    } catch (e) {
      /* ignore */
    }
    stopWatcher = null;
  }
  startPcapFolderWatcher(logger || lastLogger);
}

function getWatchOptionsForApi() {
  return watchOptions();
}

module.exports = { startPcapFolderWatcher, restartPcapFolderWatcher, getWatchOptionsForApi };

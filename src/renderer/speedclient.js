'use strict';
// Browser speed test against the Linewatch server itself: this device ↔ the Pi.
// Latency: 12 tiny requests (median, jitter = mean change between consecutive ones).
// Download / upload: 4 parallel streams for DURATION ms; the first WARMUP ms are not counted, so TCP
// slow start does not drag the number down. Upload uses XHR because fetch() cannot report upload progress.
(function () {
  const STREAMS = 4, DURATION = 10000, WARMUP = 1500;
  const now = () => performance.now();

  async function ping(n = 12) {
    const t = [];
    for (let i = 0; i < n; i++) { const a = now(); const r = await fetch('speed/ping?r=' + Math.random(), { cache: 'no-store' }); if (r.status === 401) throw new Error('Sign in first'); t.push(now() - a); }
    const s = t.slice(2).sort((a, b) => a - b); // first two warm the connection
    const jit = t.slice(2).reduce((acc, v, i, arr) => i ? acc + Math.abs(v - arr[i - 1]) : acc, 0) / Math.max(1, t.length - 3);
    return { ping: s[Math.floor(s.length / 2)], jitter: jit };
  }

  // Counts bytes as they arrive; returns Mbit/s over the measured window.
  async function download(onRate) {
    let bytes = 0, counted = 0, t0 = now(), tMeasure = t0 + WARMUP, stop = false;
    const ctl = new AbortController();
    const stream = async () => {
      while (!stop) {
        const r = await fetch('speed/down?bytes=' + 200e6 + '&r=' + Math.random(), { cache: 'no-store', signal: ctl.signal });
        if (!r.ok) throw new Error('Download test refused (' + r.status + ')');
        const reader = r.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done || stop) break; bytes += value.length; if (now() >= tMeasure) counted += value.length; }
      }
    };
    const timer = setInterval(() => { const el = now() - tMeasure; if (el > 0) onRate && onRate(counted * 8 / (el / 1000) / 1e6); }, 250);
    const all = Promise.all(Array.from({ length: STREAMS }, stream)).catch(e => { if (e.name !== 'AbortError') throw e; });
    await new Promise(r => setTimeout(r, DURATION));
    stop = true; ctl.abort(); clearInterval(timer);
    await all.catch(() => {});
    return counted * 8 / ((now() - tMeasure) / 1000) / 1e6;
  }

  async function upload(onRate) {
    const blob = new Blob([crypto.getRandomValues(new Uint8Array(65536))].concat(Array(255).fill(0).map(() => crypto.getRandomValues(new Uint8Array(65536))))); // 16 MiB, incompressible
    let counted = 0, stop = false; const xhrs = new Set();
    const t0 = now(), tMeasure = t0 + WARMUP;
    const stream = () => new Promise((resolve) => {
      const go = () => {
        if (stop) return resolve();
        const x = new XMLHttpRequest(); xhrs.add(x);
        let last = 0;
        x.upload.onprogress = (e) => { const d = e.loaded - last; last = e.loaded; if (now() >= tMeasure) counted += d; };
        x.onloadend = () => { xhrs.delete(x); go(); };
        x.open('POST', 'speed/up'); x.setRequestHeader('content-type', 'application/octet-stream'); x.send(blob);
      };
      go();
    });
    const timer = setInterval(() => { const el = now() - tMeasure; if (el > 0) onRate && onRate(counted * 8 / (el / 1000) / 1e6); }, 250);
    const all = Promise.all(Array.from({ length: STREAMS }, stream));
    await new Promise(r => setTimeout(r, DURATION));
    stop = true; clearInterval(timer);
    const secs = (now() - tMeasure) / 1000;
    for (const x of xhrs) x.abort();
    await all;
    return counted * 8 / secs / 1e6;
  }

  /** Full run. progress({ phase, mbps }) is called while it runs. */
  async function run(progress = () => {}) {
    progress({ phase: 'ping' });
    const p = await ping();
    progress({ phase: 'download', ping: p.ping });
    const down = await download(m => progress({ phase: 'download', mbps: m, ping: p.ping }));
    progress({ phase: 'upload', down, ping: p.ping });
    const up = await upload(m => progress({ phase: 'upload', mbps: m, down, ping: p.ping }));
    return { down: Math.round(down * 10) / 10, up: Math.round(up * 10) / 10, ping: Math.round(p.ping * 10) / 10, jitter: Math.round(p.jitter * 10) / 10 };
  }

  window.SpeedClient = { run, ping, download, upload };
})();

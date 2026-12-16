(() => {
  "use strict";
  const ybApi = globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;

  const { entries } = globalThis.YummyAnimeList;
  const key = "anime:backups";
  const limit = 7;

  // Only list fields belong in a snapshot. Never include sync keys or browsing history.
  async function snapshot(data) {
    const records = entries(data).filter(record => record && !record.deleted)
      .map(({ id, title, url, status, rating }) => ({ id, title, url, status, rating }))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (!records.length) return null;
    const json = JSON.stringify(records);
    if (!globalThis.CompressionStream || !Uint8Array.prototype.toBase64) {
      return { count: records.length, json };
    }
    const compressed = new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"));
    const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
    return { count: records.length, gzip: bytes.toBase64() };
  }

  async function read(data, id) {
    const copy = data[key]?.find(item => item.id === id);
    if (!copy) return null;
    if (copy.json) return JSON.parse(copy.json);
    const compressed = new Blob([Uint8Array.fromBase64(copy.gzip)]);
    return new Response(compressed.stream().pipeThrough(new DecompressionStream("gzip"))).json();
  }

  async function checkpoint(data) {
    const copies = [...(data[key] ?? [])];
    const current = await snapshot(data);
    if (!current || (copies[0]?.gzip === current.gzip && copies[0]?.json === current.json)) return copies;
    const created = Date.now();
    const id = Math.max(created, (copies[0]?.id ?? 0) + 1);
    copies.unshift({ ...current, id, created });
    copies.splice(limit);
    // Leave room for playback and sync even on profiles near the storage quota.
    const storage = ybApi.storage.local;
    if (storage.getBytesInUse && Number.isFinite(storage.QUOTA_BYTES)) {
      const total = await storage.getBytesInUse(null);
      const used = total - await storage.getBytesInUse(key);
      const available = storage.QUOTA_BYTES - used - 512 * 1024;
      const byteLength = copy => new Blob([JSON.stringify(copy)]).size + 1;
      let size = copies.reduce((total, copy) => total + byteLength(copy), key.length + 2);
      while (copies.length && size > available) size -= byteLength(copies.pop());
      if (!copies.length) throw new Error("No room for a new backup");
    }
    await storage.set({ [key]: copies });
    return copies;
  }

  async function list(data) {
    const copies = await checkpoint(data);
    const hasTitles = entries(data).some(record => record && !record.deleted);
    return copies.map(({ id, created, count }, index) => ({ id, created, count, current: hasTitles && index === 0 }));
  }

  globalThis.YummyBackups = Object.freeze({ checkpoint, list, read });
})();

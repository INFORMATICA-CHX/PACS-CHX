// Uso real do armazenamento das imagens: soma dos arquivos na pasta configurada
// (storagePath) e capacidade/espaco livre do disco onde essa pasta esta.
import { readdirSync, statSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CACHE_MS = 30 * 1000;
let cache = null;

function folderSize(root) {
  let bytes = 0;
  let files = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) {
        try { bytes += statSync(full).size; files += 1; } catch { /* arquivo removido durante a leitura */ }
      }
    }
  }
  return { bytes, files };
}

export function getStorageUsage(storagePath, { force = false } = {}) {
  const path = resolve(String(storagePath || '.'));
  if (!force && cache && cache.path === path && Date.now() - cache.at < CACHE_MS) return cache.value;
  const { bytes, files } = folderSize(path);
  let diskTotalBytes = null;
  let diskFreeBytes = null;
  try {
    const fs = statfsSync(path);
    diskTotalBytes = Number(fs.blocks) * Number(fs.bsize);
    diskFreeBytes = Number(fs.bavail) * Number(fs.bsize);
  } catch { /* disco indisponivel */ }
  const value = { path, usedBytes: bytes, fileCount: files, diskTotalBytes, diskFreeBytes, measuredAt: new Date().toISOString() };
  cache = { path, at: Date.now(), value };
  return value;
}

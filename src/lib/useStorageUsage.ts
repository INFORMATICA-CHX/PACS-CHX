import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from './apiClient';

export interface StorageUsage {
  path: string;
  usedBytes: number;
  fileCount: number;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  licenseLimitBytes: number | null;
  measuredAt: string;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 4).toFixed(2)} TB`;
}

/** Formato padrao em todas as telas: "usado pelas imagens / capacidade total do disco". */
export function formatUsage(usage: StorageUsage | null | undefined): string {
  if (!usage) return '—';
  return `${formatBytes(usage.usedBytes)} / ${formatBytes(usage.diskTotalBytes)}`;
}

/** Uso real da pasta das imagens DICOM e do disco onde ela esta, lido do servidor. */
export function useStorageUsage(apiPort?: number, refreshMs = 60000) {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [error, setError] = useState('');
  const apiBase = window.location.protocol === 'http:' || window.location.protocol === 'https:'
    ? window.location.origin
    : `http://127.0.0.1:${apiPort ?? 4000}`;

  const refresh = useCallback(async (force = false) => {
    try {
      const response = await apiFetch(`${apiBase}/api/storage${force ? '?refresh=1' : ''}`);
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error ?? 'Armazenamento indisponivel.');
      setUsage(payload as StorageUsage);
      setError('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Armazenamento indisponivel.');
    }
  }, [apiBase]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), refreshMs);
    return () => window.clearInterval(timer);
  }, [refresh, refreshMs]);

  return { usage, error, refresh };
}

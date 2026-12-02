import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Search, Eye, Plus, Trash2, Download,
  Star, RefreshCw, X, LayoutList, LayoutGrid,
  ChevronDown, ChevronUp, HardDrive, Activity, Layers, CheckSquare2, Square,
  Clock3, AlertTriangle, CheckCircle2, ClipboardList, Save, FolderOpen, Users, Image as ImageIcon, ListChecks,
  ScanLine, Waves, Printer, BookOpen, Settings2,
} from 'lucide-react';
import type { DicomImage, Study, Series } from '@/types';
import type { PacsStore } from '@/lib/usePacsStore';
import { generateImageStack } from '@/lib/imageGenerator';
import { viewportFromImage, renderImage } from '@/lib/dicomViewer';
import { apiFetch, sessionFragment } from '@/lib/apiClient';
import { formatBytes, formatUsage, useStorageUsage } from '@/lib/useStorageUsage';

interface WorklistProps {
  store: PacsStore;
  onOpenStudy: (study: Study) => void;
  userRole?: string;
}

interface ReportTemplate { id?: number; modality: string; name: string; content: string; updated_at?: string }
type PrintJob = {
  id: number | string; status: 'queued' | 'printing' | 'printed' | 'failed' | string; printer_name?: string;
  error_message?: string; requested_at?: string; printed_at?: string; updated_at?: string; patient_name?: string;
  study_description?: string; modality?: string; accession_number?: string;
};
type ExportFormat = 'dicom' | 'jpeg';
type ServerPixelPayload = {
  width: number; height: number; bitsAllocated: number; pixelRepresentation: number; photometricInterpretation: string;
  samplesPerPixel: number; windowCenter: number; windowWidth: number; pixelSpacing: number; sliceThickness: number;
  instanceNumber: number; sliceLocation: number; pixelDataBase64: string;
};
type DateFilter = 'ALL' | 'TODAY' | 'YESTERDAY' | 'WEEK' | 'MONTH';
type ViewMode = 'list' | 'grid';
const WORKLIST_PREFS_KEY = 'pacs_worklist_prefs_v1';

function printJobStatus(job: PrintJob) {
  if (job.status === 'printed') return { label: 'Enviado', icon: CheckCircle2, className: 'border-emerald-200 bg-emerald-50 text-emerald-700' };
  if (job.status === 'failed') return { label: 'Falha', icon: AlertTriangle, className: 'border-red-200 bg-red-50 text-red-700' };
  if (job.status === 'printing') return { label: 'Enviando', icon: RefreshCw, className: 'border-blue-200 bg-blue-50 text-blue-700' };
  return { label: 'Na fila', icon: Clock3, className: 'border-amber-200 bg-amber-50 text-amber-700' };
}

function formatPrintJobDate(value?: string) {
  if (!value) return '-';
  const date = new Date(value.endsWith('Z') ? value : `${value}Z`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function loadWorklistPrefs(): { favorites: string[]; viewMode: ViewMode } {
  try {
    const raw = localStorage.getItem(WORKLIST_PREFS_KEY);
    if (raw) return JSON.parse(raw) as { favorites: string[]; viewMode: ViewMode };
  } catch {
    /* ignore */
  }
  return { favorites: [], viewMode: 'list' };
}

function safeFileName(value: string) {
  return (value || 'sem-nome').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').slice(0, 90);
}

function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function imageFromServerPixels(payload: ServerPixelPayload): DicomImage {
  const width = Number(payload.width) || 0;
  const height = Number(payload.height) || 0;
  if (!width || !height || !payload.pixelDataBase64) throw new Error('DICOM sem pixels suportados.');
  const samplesPerPixel = Math.max(1, Number(payload.samplesPerPixel) || 1);
  const bitsAllocated = Number(payload.bitsAllocated) || 16;
  const pixelRepresentation = Number(payload.pixelRepresentation) || 0;
  const bytes = base64ToBytes(payload.pixelDataBase64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixelData = new Float32Array(width * height);
  for (let i = 0; i < pixelData.length; i++) {
    let value = 0;
    for (let sample = 0; sample < samplesPerPixel; sample++) {
      const sampleIndex = i * samplesPerPixel + sample;
      if (bitsAllocated <= 8) value += bytes[sampleIndex] ?? 0;
      else {
        const offset = sampleIndex * 2;
        if (offset + 1 < bytes.length) value += pixelRepresentation === 1 ? view.getInt16(offset, true) : view.getUint16(offset, true);
      }
    }
    pixelData[i] = value / samplesPerPixel;
  }
  return {
    width, height, pixelData,
    pixelSpacing: Number(payload.pixelSpacing) || 1,
    sliceThickness: Number(payload.sliceThickness) || 1,
    windowCenter: Number(payload.windowCenter) || 40,
    windowWidth: Number(payload.windowWidth) || 400,
    instanceNumber: Number(payload.instanceNumber) || 0,
    sliceLocation: Number(payload.sliceLocation) || 0,
    photometricInterpretation: payload.photometricInterpretation === 'MONOCHROME1' ? 'MONOCHROME1' : 'MONOCHROME2',
  };
}

function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/jpeg', quality = 0.92) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Falha ao gerar JPEG.')), type, quality);
  });
}

function exportFooterDate(value?: string) {
  if (!value) return '-';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value.split('-').reverse().join('/');
  return value;
}

function exportFooterTime(value?: string) {
  if (!value) return '-';
  return value.slice(0, 8);
}

function exportFooterLines(study: Study): string[] {
  const line1 = `PACIENTE: ${formatName(study.patientName) || '-'}   ID: ${study.patientId || '-'}   SEXO: ${study.patientSex || '-'}   NASC: ${exportFooterDate(study.patientBirthDate)}`;
  const line2 = `ESTUDO: ${study.studyDescription || '-'}   MOD: ${study.modality || '-'}   DATA: ${exportFooterDate(study.studyDate)} ${exportFooterTime(study.studyTime)}${study.institution ? `   INST: ${study.institution}` : ''}`;
  return [line1, line2];
}

async function renderPixelPayloadToJpeg(payload: ServerPixelPayload, footerLines: string[] = []) {
  const image = imageFromServerPixels(payload);
  const canvas = document.createElement('canvas');
  const fontSize = footerLines.length ? Math.max(14, Math.round(image.width * 0.022)) : 0;
  const lineHeight = Math.round(fontSize * 1.5);
  const footerPadding = Math.round(fontSize * 0.6);
  const footerHeight = footerLines.length ? lineHeight * footerLines.length + footerPadding * 2 : 0;
  canvas.width = image.width;
  canvas.height = image.height + footerHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas indisponvel.');
  renderImage(ctx, image, viewportFromImage(image), image.width, image.height);
  if (footerHeight) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, image.height, canvas.width, footerHeight);
    ctx.fillStyle = '#fff';
    ctx.font = `bold ${fontSize}px monospace`;
    ctx.textBaseline = 'top';
    footerLines.forEach((line, index) => ctx.fillText(line, footerPadding, image.height + footerPadding + index * lineHeight));
  }
  return canvasToBlob(canvas);
}

function crc32(bytes: Uint8Array) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}

function u16(value: number) { const out = new Uint8Array(2); new DataView(out.buffer).setUint16(0, value, true); return out; }
function u32(value: number) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, value, true); return out; }

async function createZip(files: Array<{ name: string; blob: Blob }>) {
  const encoder = new TextEncoder();
  const localParts: BlobPart[] = [];
  const centralParts: BlobPart[] = [];
  let offset = 0;
  for (const file of files) {
    const data = new Uint8Array(await file.blob.arrayBuffer());
    const name = encoder.encode(file.name);
    const crc = crc32(data);
    const local: Uint8Array[] = [u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), name];
    localParts.push(...local, data);
    const central: Uint8Array[] = [u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name];
    centralParts.push(...central);
    offset += local.reduce((sum, part) => sum + part.byteLength, 0) + data.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + (part instanceof Uint8Array ? part.byteLength : new Blob([part]).size), 0);
  const end = [u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length), u32(centralSize), u32(offset), u16(0)];
  return new Blob([...localParts, ...centralParts, ...end], { type: 'application/zip' });
}

//     Modality color palette                                                   

const MODALITY_COLORS: Record<string, { bg: string; light: string; text: string }> = {
  XR:  { bg: '#0ea5e9', light: '#e0f2fe', text: '#0369a1' },
  CT:  { bg: '#2563eb', light: '#dbeafe', text: '#1d4ed8' },
  MR:  { bg: '#7c3aed', light: '#ede9fe', text: '#6d28d9' },
  CR:  { bg: '#059669', light: '#d1fae5', text: '#047857' },
  DX:  { bg: '#d97706', light: '#fef3c7', text: '#b45309' },
  US:  { bg: '#0891b2', light: '#cffafe', text: '#0e7490' },
  XA:  { bg: '#dc2626', light: '#fee2e2', text: '#b91c1c' },
  MG:  { bg: '#db2777', light: '#fce7f3', text: '#be185d' },
  NM:  { bg: '#7c2d12', light: '#ffedd5', text: '#9a3412' },
  PT:  { bg: '#ca8a04', light: '#fefce8', text: '#a16207' },
};
const DEFAULT_MOD = { bg: '#475569', light: '#f1f5f9', text: '#334155' };

const DICOM_MODALITIES = [
  ['XR', 'Radiografia'], ['CT', 'Tomografia Computadorizada'], ['MR', 'Ressonncia Magntica'],
  ['US', 'Ultrassonografia'], ['MG', 'Mamografia'],
] as const;

const EXTRA_COLORS = [
  { bg: '#0ea5e9', light: '#e0f2fe', text: '#0369a1' }, { bg: '#14b8a6', light: '#ccfbf1', text: '#0f766e' },
  { bg: '#8b5cf6', light: '#ede9fe', text: '#6d28d9' }, { bg: '#f97316', light: '#ffedd5', text: '#c2410c' },
  { bg: '#e11d48', light: '#ffe4e6', text: '#be123c' }, { bg: '#84cc16', light: '#ecfccb', text: '#4d7c0f' },
];

function modColor(m: string) { return MODALITY_COLORS[m] ?? EXTRA_COLORS[[...m].reduce((sum, char) => sum + char.charCodeAt(0), 0) % EXTRA_COLORS.length] ?? DEFAULT_MOD; }

function ModalityIcon({ code, size = 12 }: { code: string; size?: number }) {
  if (code === 'US') return <Waves size={size} />;
  return <ScanLine size={size} />;
}

//     Helpers                                                                  

function formatName(raw: string): string {
  const parts = raw.split('^').filter(Boolean);
  const full = [parts[1] ?? '', parts[0] ?? ''].filter(Boolean).join(' ');
  return full.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function calcAge(bd: string): string {
  if (!bd) return '';
  const birth = new Date(bd);
  const now = new Date();
  const age = now.getFullYear() - birth.getFullYear() -
    (now < new Date(now.getFullYear(), birth.getMonth(), birth.getDate()) ? 1 : 0);
  return `${age}A`;
}

function formatRelDate(date: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const yest  = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (date === today) return 'Hoje';
  if (date === yest)  return 'Ontem';
  const [y, m, d] = date.split('-');
  return `${d}/${m}/${y.slice(2)}`;
}

function formatTime(t: string) { return t.slice(0, 5); }

function QueueStat({ label, value, className }: { label: string; value: number; className: string }) {
  return <div className={`rounded-xl border p-3 ${className}`}><div className="text-[10px] font-bold uppercase tracking-wide">{label}</div><div className="mt-1 text-2xl font-bold">{value}</div></div>;
}

//     Thumbnail hook                                                            

// generateImageStack is a deterministic (seeded) synthetic renderer, so the
// same series/bodyPart/modality always produces the same thumbnail - caching
// it here means remounting a card (filtering, sorting, switching views)
// reuses the result instead of redoing the per-pixel noise generation.
const thumbCache = new Map<string, string>();

function useThumb(study: Study, seriesList: Series[]) {
  const match = seriesList.find((sr) => sr.studyId === study.id);
  const seriesId = match?.id ?? '';
  const bodyPart = match?.bodyPartExamined ?? '';
  const modality = match?.modality ?? '';
  return useMemo(() => {
    if (!seriesId) return '';
    const cacheKey = `${seriesId}|${bodyPart}|${modality}`;
    const cached = thumbCache.get(cacheKey);
    if (cached) return cached;
    const stack = generateImageStack(seriesId, bodyPart, modality, 1);
    if (!stack.length) return '';
    const c = document.createElement('canvas');
    c.width = 80; c.height = 80;
    renderImage(c.getContext('2d')!, stack[0], viewportFromImage(stack[0]), 80, 80);
    const dataUrl = c.toDataURL();
    thumbCache.set(cacheKey, dataUrl);
    return dataUrl;
  }, [seriesId, bodyPart, modality]);
}

//     Study list row                                                            

function StudyRow({
  study, selected, fav, reportStatus, onSelect, onFav, onOpen,
}: {
  study: Study; selected: boolean; fav: boolean;
  reportStatus: 'pending' | 'draft' | 'signed';
  onSelect: () => void; onFav: (e: React.MouseEvent) => void; onOpen: () => void;
}) {
  const col = modColor(study.modality);
  const isToday = study.studyDate === new Date().toISOString().slice(0, 10);
  const priority = Number.parseInt(study.id, 10) % 5 === 0 ? 'STAT' : Number.parseInt(study.id, 10) % 3 === 0 ? 'URGENTE' : 'ROTINA';

  return (
    <div
      onClick={onSelect}
      onDoubleClick={onOpen}
      className="pacs-study-row group relative flex min-h-[72px] items-center gap-3 px-4 py-2.5 cursor-pointer transition-all select-none"
      style={{
        background: selected ? col.light : 'white',
        border: selected ? `1.5px solid ${col.bg}` : '1.5px solid transparent',
        boxShadow: selected ? `0 0 0 1px ${col.bg}22` : undefined,
      }}
      onMouseEnter={(e) => { if (!selected) (e.currentTarget as HTMLElement).style.background = '#f8fafc'; }}
      onMouseLeave={(e) => { if (!selected) (e.currentTarget as HTMLElement).style.background = 'white'; }}
    >
      <div className="w-16 flex-shrink-0"><span className={`inline-flex rounded px-2 py-1 text-[9px] font-bold ${priority === 'STAT' ? 'bg-red-600 text-white' : priority === 'URGENTE' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-500'}`}>{priority}</span></div>

      {/* Patient info */}
      <div className="w-44 flex-shrink-0 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="truncate font-semibold text-[13px] text-slate-800">
            {formatName(study.patientName)}
          </span>
          {isToday && (
            <span className="flex-shrink-0 rounded-full px-1.5 py-px text-[10px] font-semibold" style={{ background: '#dcfce7', color: '#15803d' }}>
              Hoje
            </span>
          )}
        </div>
        <div className="text-[11px] text-slate-400 mt-0.5 truncate">
          {study.patientId.replace('PT-', '')}  {calcAge(study.patientBirthDate)}  {study.patientSex}
        </div>
      </div>

      <div className="hidden w-28 flex-shrink-0 font-mono text-[10px] leading-4 text-slate-500 md:block">
        <div>PID-{study.patientId.replace(/^CHX-DEMO-/, '')}</div>
        <div className="break-all">{study.accessionNumber}</div>
      </div>

      <div className="w-12 flex-shrink-0"><span className="inline-flex min-w-9 justify-center rounded-md border px-2 py-1 text-[10px] font-bold" style={{ background: col.light, color: col.text, borderColor: `${col.bg}55` }}>{study.modality}</span></div>

      {/* Description */}
      <div className="flex-1 min-w-0 hidden sm:block">
        <div className="truncate text-[13px] text-slate-600 font-medium">{study.studyDescription}</div>
        <div className="text-[10px] text-slate-400 mt-0.5 truncate">{study.institution || 'CHX Medical Center'}  Dr(a). {formatName(study.referringPhysician || 'NO^INFORMADO')}</div>
      </div>

      {/* Series + images */}
      <div className="flex-shrink-0 w-14 text-right hidden lg:block">
        <div className="text-[13px] font-semibold text-slate-600">{study.seriesCount}S</div>
        <div className="text-[11px] text-slate-400">{study.imageCount} img</div>
      </div>

      {/* Date */}
      <div className="flex-shrink-0 w-14 text-right">
        <div className="text-[13px] font-semibold" style={{ color: isToday ? col.text : '#475569' }}>
          {formatRelDate(study.studyDate)}
        </div>
        <div className="text-[11px] text-slate-400">{formatTime(study.studyTime)}</div>
      </div>

      <div className="hidden w-24 flex-shrink-0 xl:block">
        <span className={`inline-flex rounded-full px-2 py-1 text-[10px] font-semibold ${reportStatus === 'signed' ? 'bg-emerald-50 text-emerald-700' : reportStatus === 'draft' ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'}`}>
          {reportStatus === 'signed' ? 'Laudado' : reportStatus === 'draft' ? 'Em laudo' : 'Aguardando'}
        </span>
      </div>

      {/* Hover actions */}
      <div className="flex-shrink-0 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <button
          onClick={(e) => { e.stopPropagation(); onOpen(); }}
          title="Visualizar"
          className="p-1.5 rounded-lg text-white transition-colors"
          style={{ background: col.bg }}
        >
          <Eye size={13} />
        </button>
        <button
          onClick={(e) => { e.stopPropagation(); onFav(e); }}
          title={fav ? 'Remover favorito' : 'Favoritar'}
          className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 transition-colors"
        >
          <Star size={13} fill={fav ? '#f59e0b' : 'none'} className={fav ? 'text-amber-400' : 'text-slate-400'} />
        </button>
      </div>
    </div>
  );
}

//     Study grid card                                                           

function StudyCard({
  study, selected, seriesList, onSelect, onOpen,
}: {
  study: Study; selected: boolean; seriesList: Series[];
  onSelect: () => void; onOpen: () => void;
}) {
  const col = modColor(study.modality);
  const thumb = useThumb(study, seriesList);
  const isToday = study.studyDate === new Date().toISOString().slice(0, 10);

  return (
    <div
      onClick={onSelect}
      onDoubleClick={onOpen}
      className="rounded-xl overflow-hidden cursor-pointer transition-all"
      style={{
        background: 'white',
        border: selected ? `2px solid ${col.bg}` : '2px solid #e2e8f0',
        boxShadow: selected ? `0 4px 14px ${col.bg}33` : '0 1px 4px rgba(0,0,0,0.06)',
      }}
    >
      {/* Thumbnail / modality area */}
      <div className="h-28 relative flex items-center justify-center" style={{ background: '#000' }}>
        {thumb
          ? <img src={thumb} alt="" className="w-full h-full object-cover" />
          : (
            <div className="w-14 h-14 rounded-2xl flex items-center justify-center text-white font-bold text-lg" style={{ background: col.bg }}>
              {study.modality}
            </div>
          )
        }
        <div className="absolute top-2 left-2">
          <span className="rounded px-1.5 py-0.5 text-[10px] font-bold text-white" style={{ background: col.bg }}>
            {study.modality}
          </span>
        </div>
        {isToday && (
          <div className="absolute top-2 right-2">
            <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: '#dcfce7', color: '#15803d' }}>
              Hoje
            </span>
          </div>
        )}
      </div>
      {/* Card info */}
      <div className="p-3">
        <div className="font-semibold text-[13px] text-slate-800 truncate">{formatName(study.patientName)}</div>
        <div className="text-[11px] text-slate-500 mt-0.5 truncate">{study.studyDescription}</div>
        <div className="flex items-center justify-between mt-2">
          <span className="text-[11px] font-semibold" style={{ color: col.text }}>{formatRelDate(study.studyDate)}</span>
          <span className="text-[11px] text-slate-400">{study.seriesCount}S  {study.imageCount}img</span>
        </div>
        <button
          onClick={(e) => { e.stopPropagation(); onOpen(); }}
          className="mt-2 w-full rounded-lg py-1.5 text-[12px] font-semibold text-white transition-opacity hover:opacity-90"
          style={{ background: col.bg }}
        >
          Abrir
        </button>
      </div>
    </div>
  );
}

//     Main Worklist                                                             

export function Worklist({ store, onOpenStudy, userRole = 'viewer' }: WorklistProps) {
  const { studies, series, status, addLog, dataLoading, dataError, refreshData } = store;
  const { usage: storage } = useStorageUsage(store.config.apiPort);
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState<DateFilter>('ALL');
  const [modalityFilter, setModalityFilter] = useState('ALL');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [favorites, setFavorites] = useState<Set<string>>(() => new Set(loadWorklistPrefs().favorites));
  const [viewMode, setViewMode] = useState<ViewMode>(() => loadWorklistPrefs().viewMode);
  const sidebarOpen = true;
  const [sortCol, setSortCol] = useState<'date' | 'name' | 'modality'>('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [actionBusy, setActionBusy] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [reports, setReports] = useState<Record<string, { text?: string; status: 'draft' | 'signed'; updatedAt: string }>>({});
  const [reportStudy, setReportStudy] = useState<Study | null>(null);
  const [reportText, setReportText] = useState('');
  const [workspaceMode, setWorkspaceMode] = useState<'worklist' | 'reports'>('worklist');
  const [templates, setTemplates] = useState<ReportTemplate[]>([]);
  const [templateManagerOpen, setTemplateManagerOpen] = useState(false);
  const [selectedTemplateModality, setSelectedTemplateModality] = useState('MG');
  const [templateDraft, setTemplateDraft] = useState<ReportTemplate>({ modality: 'MG', name: 'Mamografia', content: '' });
  const [templateBusy, setTemplateBusy] = useState(false);
  const [printQueueOpen, setPrintQueueOpen] = useState(false);
  const [printJobs, setPrintJobs] = useState<PrintJob[]>([]);
  const [printQueueLoading, setPrintQueueLoading] = useState(false);
  const [printQueueError, setPrintQueueError] = useState('');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportMenuPos, setExportMenuPos] = useState({ left: 0, top: 0 });
  const [exportStatus, setExportStatus] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const canReport = userRole === 'radiologist' || userRole === 'master';
  const canDeleteStudies = ['admin', 'master', 'maintenance', 'technician'].includes(userRole);
  const refreshPrintQueue = useCallback(async (showLoading = false) => {
    if (showLoading) setPrintQueueLoading(true);
    try {
      const response = await apiFetch('/api/print-jobs');
      const rows = await response.json().catch(() => []);
      if (!response.ok) throw new Error(rows.error ?? 'Falha ao carregar fila de impressao.');
      setPrintJobs(Array.isArray(rows) ? rows : []);
      setPrintQueueError('');
    } catch (error) {
      setPrintQueueError(error instanceof Error ? error.message : 'Falha ao carregar fila de impressao.');
    } finally {
      if (showLoading) setPrintQueueLoading(false);
    }
  }, []);
  const openPrintCenter = (mode: 'dicom' | 'paper') => {
    if (mode === 'dicom' && !selectedIds.size) {
      setPrintQueueOpen(true);
      void refreshPrintQueue(true);
      return;
    }
    const url = new URL('/viewer', window.location.origin);
    url.searchParams.set('module', 'printing');
    url.searchParams.set('printMode', mode);
    if (selectedIds.size) url.searchParams.set('studies', [...selectedIds].join(','));
    url.hash = sessionFragment();
    window.open(url.toString(), `pacs-print-${mode}`);
  };

  useEffect(() => {
    if (!printQueueOpen) return;
    const timer = window.setInterval(() => void refreshPrintQueue(), 4000);
    return () => window.clearInterval(timer);
  }, [printQueueOpen, refreshPrintQueue]);

  useEffect(() => {
    localStorage.setItem(WORKLIST_PREFS_KEY, JSON.stringify({ favorites: [...favorites], viewMode }));
  }, [favorites, viewMode]);

  useEffect(() => { apiFetch('/api/reports/statuses').then((response) => response.ok ? response.json() : []).then((rows) => { const next: typeof reports = {}; for (const row of rows) next[String(row.study_id)] = { status: row.status, updatedAt: String(row.updated_at ?? '') }; setReports(next); }).catch(() => undefined); }, [studies.length]);

  const loadTemplates = useCallback(async () => {
    if (!canReport) return;
    const response = await apiFetch('/api/report-templates');
    if (!response.ok) return;
    const rows = await response.json() as ReportTemplate[];
    setTemplates(rows);
    const selected = rows.find((item) => item.modality === selectedTemplateModality) ?? rows[0];
    if (selected) { setSelectedTemplateModality(selected.modality); setTemplateDraft({ ...selected }); }
  }, [canReport, selectedTemplateModality]);

  useEffect(() => { if (canReport) void loadTemplates(); else if (workspaceMode === 'reports') setWorkspaceMode('worklist'); }, [canReport, loadTemplates, workspaceMode]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'Enter' && firstSelected) onOpenStudy(firstSelected);
      if (e.key.toLowerCase() === 'g') setViewMode((mode) => mode === 'grid' ? 'list' : 'grid');
      if (e.key === 'Escape') setSelectedIds(new Set());
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  // Stats for sidebar
  const stats = useMemo(() => {
    const today    = new Date().toISOString().slice(0, 10);
    const weekAgo  = new Date(Date.now() - 7  * 86400000).toISOString().slice(0, 10);
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const byCounts: Record<string, number> = {};
    studies.forEach((s) => { byCounts[s.modality] = (byCounts[s.modality] ?? 0) + 1; });
    return {
      total:  studies.length,
      today:  studies.filter((s) => s.studyDate === today).length,
      week:   studies.filter((s) => s.studyDate >= weekAgo).length,
      month:  studies.filter((s) => s.studyDate >= monthAgo).length,
      byMod:  byCounts,
    };
  }, [studies]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const today     = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const weekAgo   = new Date(Date.now() - 7  * 86400000).toISOString().slice(0, 10);
    const monthAgo  = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);

    return studies
      .filter((s) => {
        if (dateFilter === 'TODAY'     && s.studyDate !== today)     return false;
        if (dateFilter === 'YESTERDAY' && s.studyDate !== yesterday) return false;
        if (dateFilter === 'WEEK'      && s.studyDate < weekAgo)     return false;
        if (dateFilter === 'MONTH'     && s.studyDate < monthAgo)    return false;
        if (modalityFilter === 'XR' && !['CR', 'DX', 'RG'].includes(s.modality)) return false;
        if (modalityFilter !== 'ALL' && modalityFilter !== 'XR' && s.modality !== modalityFilter) return false;
        if (!q) return true;
        return (
          s.patientName.toLowerCase().includes(q) ||
          s.patientId.toLowerCase().includes(q) ||
          s.studyDescription.toLowerCase().includes(q) ||
          s.accessionNumber.toLowerCase().includes(q) ||
          s.modality.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        let cmp = 0;
        if (sortCol === 'date')     cmp = (a.updatedAt || `${a.studyDate} ${a.studyTime}`).localeCompare(b.updatedAt || `${b.studyDate} ${b.studyTime}`);
        if (sortCol === 'name')     cmp = a.patientName.localeCompare(b.patientName);
        if (sortCol === 'modality') cmp = a.modality.localeCompare(b.modality);
        return sortDir === 'desc' ? -cmp : cmp;
      });
  }, [studies, search, dateFilter, modalityFilter, sortCol, sortDir]);

  // Virtualize the list view so only the rows currently in the scroll
  // viewport are mounted - with thousands of studies, rendering every
  // row as real DOM nodes is what makes the worklist feel slow.
  const LIST_ROW_HEIGHT = 72;
  const listScrollRef = useRef<HTMLDivElement>(null);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(0);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el || viewMode !== 'list') return;
    const updateHeight = () => setListViewportHeight(el.clientHeight);
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewMode]);

  useEffect(() => {
    setListScrollTop(0);
    listScrollRef.current?.scrollTo({ top: 0 });
  }, [search, dateFilter, modalityFilter, sortCol, sortDir]);

  const listOverscan = 8;
  const listStartIndex = Math.max(0, Math.floor(listScrollTop / LIST_ROW_HEIGHT) - listOverscan);
  const listEndIndex = Math.min(filtered.length, Math.ceil((listScrollTop + listViewportHeight) / LIST_ROW_HEIGHT) + listOverscan);
  const visibleStudies = viewMode === 'list' ? filtered.slice(listStartIndex, listEndIndex) : filtered;
  const listTopPad = listStartIndex * LIST_ROW_HEIGHT;
  const listBottomPad = (filtered.length - listEndIndex) * LIST_ROW_HEIGHT;

  const toggleSelect = (id: string) =>
    setSelectedIds((prev) => prev.has(id) ? new Set() : new Set([id]));

  const toggleFav = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setFavorites((prev) => { const n = new Set(prev); if (n.has(id)) { n.delete(id); } else { n.add(id); } return n; });
  };

  const sortBy = (col: typeof sortCol) => {
    if (sortCol === col) setSortDir((d) => d === 'asc' ? 'desc' : 'asc');
    else { setSortCol(col); setSortDir('asc'); }
  };

  const firstSelected = filtered.find((s) => selectedIds.has(s.id));
  // Barra = quanto do disco onde estao as imagens ja esta ocupado (dados reais do servidor).
  const diskUsedBytes = storage?.diskTotalBytes != null && storage.diskFreeBytes != null ? storage.diskTotalBytes - storage.diskFreeBytes : null;
  const storagePct = diskUsedBytes != null && storage?.diskTotalBytes ? Math.min(100, (diskUsedBytes / storage.diskTotalBytes) * 100) : 0;
  const imagesPct = storage?.diskTotalBytes ? Math.min(storagePct, (storage.usedBytes / storage.diskTotalBytes) * 100) : 0;
  const storageTitle = storage ? `Imagens: ${formatBytes(storage.usedBytes)} em ${storage.path}
Disco: ${formatBytes(storage.diskFreeBytes)} livres de ${formatBytes(storage.diskTotalBytes)}` : 'Armazenamento indisponivel';
  const selectedStudies = filtered.filter((s) => selectedIds.has(s.id));
  const selectedStudy = selectedStudies[0] ?? null;
  const applyTemplateVariables = (content: string, study: Study) => {
    const values: Record<string, string> = { PACIENTE: formatName(study.patientName), ID_PACIENTE: study.patientId, MODALIDADE: study.modality, DESCRICAO_EXAME: study.studyDescription || study.modality, INDICACAO: '', DATA_EXAME: study.studyDate };
    return Object.entries(values).reduce((text, [key, value]) => text.split(`{{${key}}}`).join(value), content);
  };

  const openReport = (study = selectedStudy) => {
    if (!study) return;
    setReportStudy(study);
    const existing = reports[study.id]?.text;
    const template = templates.find((item) => item.modality === study.modality);
    setReportText(existing ?? applyTemplateVariables(template?.content ?? 'ACHADOS:\n\n\nCONCLUSO:\n', study));
    if (reports[study.id] && existing === undefined) {
      apiFetch(`/api/reports/study/${study.id}`)
        .then((response) => response.ok ? response.json() : null)
        .then((report) => {
          if (!report) return;
          const text = String(report.content ?? '');
          setReportText(text);
          setReports((current) => ({ ...current, [study.id]: { text, status: report.status, updatedAt: String(report.updated_at ?? '') } }));
        })
        .catch(() => undefined);
    }
  };
  const selectTemplate = (modality: string) => {
    setSelectedTemplateModality(modality);
    const selected = templates.find((item) => item.modality === modality);
    setTemplateDraft(selected ? { ...selected } : { modality, name: modality, content: 'ACHADOS:\n\n\nCONCLUSO:\n' });
  };
  const saveTemplate = async () => {
    setTemplateBusy(true);
    try {
      const response = await apiFetch(`/api/report-templates/${encodeURIComponent(templateDraft.modality)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: templateDraft.name, content: templateDraft.content }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error ?? 'No foi possvel salvar o modelo.');
      await loadTemplates();
      addLog('success', `Modelo ${templateDraft.modality} atualizado`, 'REPORT');
    } catch (error) { addLog('error', error instanceof Error ? error.message : 'Falha ao salvar modelo', 'REPORT'); }
    finally { setTemplateBusy(false); }
  };
  const saveReport = async (status: 'draft' | 'signed') => {
    if (!reportStudy) return;
    const response = await apiFetch(`/api/reports/study/${reportStudy.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: reportText, status }) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) { addLog('error', result.error ?? 'No foi possvel salvar o laudo.', 'REPORT'); return; }
    setReports((current) => ({ ...current, [reportStudy.id]: { text: reportText, status, updatedAt: new Date().toISOString() } }));
    addLog('success', `Laudo ${status === 'signed' ? 'assinado' : 'salvo'}: ${reportStudy.accessionNumber}`, 'REPORT');
    setReportStudy(null);
  };

  const exportSelection = async (format: ExportFormat) => {
    if (selectedStudies.length === 0) {
      addLog('warning', 'Exportar: nenhum estudo selecionado', 'WORKLIST');
      setExportStatus({ kind: 'error', text: 'Selecione ao menos um estudo antes de exportar.' });
      return;
    }
    setExportMenuOpen(false);
    setActionBusy(true);
    setExportStatus(null);
    try {
      const files: Array<{ name: string; blob: Blob }> = [];
      for (const study of selectedStudies) {
        // viewer-data caps instances at MAX_VIEWER_IMAGES for on-screen viewing
        // performance, so export walks series/instances directly to get every
        // image in the study instead of a truncated subset.
        const seriesResponse = await apiFetch(`/api/studies/${study.id}/series`);
        const seriesRows = await seriesResponse.json().catch(() => []) as Array<{ id: string | number }>;
        if (!seriesResponse.ok) throw new Error('Falha ao carregar as series do estudo.');
        const instances: Array<{ id: string | number }> = [];
        for (const seriesRow of seriesRows as Array<{ id: string | number }>) {
          const instancesResponse = await apiFetch(`/api/series/${seriesRow.id}/instances`);
          const instanceRows = await instancesResponse.json().catch(() => []) as Array<{ id: string | number }>;
          if (!instancesResponse.ok) throw new Error('Falha ao carregar as imagens do estudo.');
          instances.push(...instanceRows);
        }
        if (!instances.length) throw new Error(`O estudo de ${formatName(study.patientName)} nao possui imagens para exportar.`);
        const folder = `${safeFileName(study.patientName)}_${safeFileName(study.accessionNumber || study.id)}`;
        const footerLines = exportFooterLines(study);
        for (let index = 0; index < instances.length; index++) {
          const instance = instances[index];
          const number = String(index + 1).padStart(4, '0');
          if (format === 'dicom') {
            const response = await apiFetch(`/api/instances/${instance.id}/file`);
            if (!response.ok) throw new Error(`Falha ao baixar DICOM ${number}.`);
            files.push({ name: `${folder}/${number}.dcm`, blob: await response.blob() });
          } else {
            const response = await apiFetch(`/api/instances/${instance.id}/pixels`);
            const payload = await response.json().catch(() => null) as ServerPixelPayload | null;
            if (!response.ok || !payload) throw new Error(`Falha ao gerar JPEG ${number}.`);
            files.push({ name: `${folder}/${number}.jpg`, blob: await renderPixelPayloadToJpeg(payload, footerLines) });
          }
        }
      }
      const zip = await createZip(files);
      const suffix = format === 'dicom' ? 'dicom' : 'jpeg';
      const baseName = selectedStudies.length === 1
        ? `${safeFileName(selectedStudies[0].patientName)}-${safeFileName(selectedStudies[0].accessionNumber || selectedStudies[0].id)}`
        : `pacs-chx-${selectedStudies.length}-estudos`;
      downloadBlob(zip, `${baseName}-${suffix}.zip`);
      const successText = `Exportadas ${files.length} imagem(ns) em ${format.toUpperCase()}.`;
      addLog('success', successText, 'WORKLIST');
      setExportStatus({ kind: 'success', text: successText });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Falha ao exportar imagens.';
      addLog('error', message, 'WORKLIST');
      setExportStatus({ kind: 'error', text: message });
    } finally {
      setActionBusy(false);
    }
  };

  const importFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setActionBusy(true);
    let imported = 0;
    const failures: string[] = [];
    const importedStudyIds = new Set<string>();
    for (const file of Array.from(files)) {
      try {
        const response = await apiFetch('/api/import-file', { method: 'POST', headers: { 'Content-Type': 'application/dicom', 'X-File-Name': file.name }, body: file });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error ?? 'Falha na importao');
        imported += 1;
        if (result.studyId) importedStudyIds.add(String(result.studyId));
      } catch (error) { failures.push(`${file.name}: ${error instanceof Error ? error.message : 'erro'}`); }
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
    await refreshData();
    if (importedStudyIds.size) {
      setSearch('');
      setDateFilter('ALL');
      const firstImportedId = importedStudyIds.values().next().value;
      setSelectedIds(typeof firstImportedId === 'string' ? new Set([firstImportedId]) : new Set());
    }
    addLog(failures.length ? 'warning' : 'success', `${imported} arquivo(s) DICOM importado(s)${failures.length ? `; ${failures.length} falharam` : ''}`, 'IMPORT');
    setActionBusy(false);
  };

  const deleteSelection = async () => {
    if (!canDeleteStudies) { window.alert('Seu perfil nao tem permissao para excluir exames. Entre com um usuario administrador, tecnico ou manutencao.'); return; }
    if (!selectedStudies.length || !window.confirm(`Excluir definitivamente ${selectedStudies.length} estudo(s) e seus arquivos DICOM?`)) return;
    setActionBusy(true);
    let deleted = 0;
    const failedIds = new Set<string>();
    const failures: string[] = [];
    try {
      for (const study of selectedStudies) {
        try {
          const response = await apiFetch(`/api/studies/${study.id}`, { method: 'DELETE' });
          const result = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(result.error ?? 'Nao foi possivel excluir.');
          deleted += 1;
        } catch (error) {
          failedIds.add(study.id);
          failures.push(`${formatName(study.patientName)}: ${error instanceof Error ? error.message : 'erro'}`);
        }
      }
      setSelectedIds(failedIds);
      await refreshData();
      if (deleted) addLog('warning', `${deleted} estudo(s) excluido(s)`, 'DATABASE');
      if (failures.length) {
        const message = `Falha ao excluir ${failures.length} estudo(s): ${failures.slice(0, 3).join('; ')}`;
        addLog('error', message, 'DATABASE');
        window.alert(message);
      }
    } finally {
      setActionBusy(false);
    }
  };

  const refreshWorklist = () => {
    setSearch('');
    setDateFilter('ALL');
    setModalityFilter('ALL');
    setSelectedIds(new Set());
    void refreshData();
    addLog('info', 'Worklist atualizada e filtros limpos', 'WORKLIST');
  };

  const clearSelection = () => setSelectedIds(new Set());

  const DATE_FILTERS: { key: DateFilter; label: string; count: number }[] = [
    { key: 'ALL',       label: 'Todos',   count: stats.total },
    { key: 'TODAY',     label: 'Hoje',    count: stats.today },
    { key: 'YESTERDAY', label: 'Ontem',   count: 0 },
    { key: 'WEEK',      label: '7 dias',  count: stats.week },
    { key: 'MONTH',     label: '30 dias', count: stats.month },
  ];

  return (
    <div className="pacs-worklist relative flex h-full w-full min-w-0 overflow-hidden" style={{ background: '#f3f7fc' }}>
      {(dataLoading || dataError) && <div className={`absolute left-1/2 top-20 z-50 -translate-x-1/2 rounded-lg border px-4 py-2 text-xs shadow-lg ${dataError ? 'border-red-200 bg-red-50 text-red-700' : 'border-blue-200 bg-white text-blue-700'}`}>{dataError ?? 'Atualizando Worklist...'}</div>}
      {exportStatus && <div className={`absolute left-1/2 top-32 z-50 flex max-w-md -translate-x-1/2 items-center gap-2 rounded-lg border px-4 py-2 text-xs shadow-lg ${exportStatus.kind === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-red-200 bg-red-50 text-red-700'}`}><span>{exportStatus.text}</span><button onClick={() => setExportStatus(null)} className="ml-1 opacity-60 hover:opacity-100"><X size={12} /></button></div>}
      {printQueueOpen && <div className="absolute inset-0 z-[90] flex items-center justify-center bg-slate-950/55 p-6 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) setPrintQueueOpen(false); }}>
        <div className="flex h-[76vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
          <div className="flex items-center gap-3 border-b border-slate-200 px-6 py-4">
            <div className="rounded-xl bg-cyan-50 p-2 text-cyan-700"><Printer size={20} /></div>
            <div><h2 className="font-bold text-slate-900">Fila de Impressao DICOM</h2><p className="text-xs text-slate-500">Acompanhe envios em andamento, concluidos e falhas.</p></div>
            <button onClick={() => void refreshPrintQueue(true)} disabled={printQueueLoading} className="ml-auto flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700 disabled:opacity-50"><RefreshCw size={14} className={printQueueLoading ? 'animate-spin' : ''} />Atualizar</button>
            <button onClick={() => setPrintQueueOpen(false)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X size={18} /></button>
          </div>
          <div className="grid grid-cols-4 gap-3 border-b border-slate-200 bg-slate-50 p-4">
            <QueueStat label="Na fila" value={printJobs.filter((job) => job.status === 'queued').length} className="text-amber-700 bg-amber-50 border-amber-200" />
            <QueueStat label="Enviando" value={printJobs.filter((job) => job.status === 'printing').length} className="text-blue-700 bg-blue-50 border-blue-200" />
            <QueueStat label="Enviados" value={printJobs.filter((job) => job.status === 'printed').length} className="text-emerald-700 bg-emerald-50 border-emerald-200" />
            <QueueStat label="Falhas" value={printJobs.filter((job) => job.status === 'failed').length} className="text-red-700 bg-red-50 border-red-200" />
          </div>
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {printQueueError && <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{printQueueError}</div>}
            {!printJobs.length && !printQueueLoading ? <div className="grid h-full place-items-center rounded-xl border border-dashed border-slate-300 text-center text-sm text-slate-400">Nenhum envio DICOM registrado.</div> : (
              <div className="overflow-hidden rounded-xl border border-slate-200">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-400"><tr><th className="px-3 py-2">Status</th><th className="px-3 py-2">Paciente / Exame</th><th className="px-3 py-2">Impressora</th><th className="px-3 py-2">Solicitado</th><th className="px-3 py-2">Finalizado</th></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {printJobs.map((job) => {
                      const info = printJobStatus(job);
                      const Icon = info.icon;
                      return <tr key={job.id} className="align-top hover:bg-blue-50/30">
                        <td className="px-3 py-3"><span className={`inline-flex min-w-[96px] items-center gap-1.5 rounded-full border px-2 py-1 font-semibold ${info.className}`}><Icon size={13} className={job.status === 'printing' ? 'animate-spin' : ''} />{info.label}</span></td>
                        <td className="px-3 py-3"><div className="font-semibold text-slate-800">{formatName(String(job.patient_name ?? 'Paciente nao informado'))}</div><div className="mt-0.5 text-slate-500">{job.study_description || job.accession_number || job.modality || 'Exame sem descricao'}</div>{job.error_message && <div className="mt-1 text-red-600">{job.error_message}</div>}</td>
                        <td className="px-3 py-3 font-mono text-slate-600">{job.printer_name || '-'}</td>
                        <td className="px-3 py-3 text-slate-500">{formatPrintJobDate(job.requested_at)}</td>
                        <td className="px-3 py-3 text-slate-500">{formatPrintJobDate(job.printed_at || job.updated_at)}</td>
                      </tr>;
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </div>}
      {templateManagerOpen && <div className="absolute inset-0 z-[80] flex items-center justify-center bg-slate-950/50 p-6 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) setTemplateManagerOpen(false); }}><div className="flex h-[78vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"><div className="flex items-center border-b border-slate-200 px-6 py-4"><div className="rounded-xl bg-blue-50 p-2 text-blue-700"><BookOpen size={20}/></div><div className="ml-3"><h2 className="font-bold text-slate-900">Modelos de laudo por modalidade</h2><p className="text-xs text-slate-500">Edite o texto que ser carregado automaticamente ao iniciar um novo laudo.</p></div><button onClick={() => setTemplateManagerOpen(false)} className="ml-auto rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X size={18}/></button></div><div className="grid min-h-0 flex-1 grid-cols-[230px_1fr]"><aside className="overflow-auto border-r border-slate-200 bg-slate-50 p-3">{templates.map((template) => <button key={template.modality} onClick={() => selectTemplate(template.modality)} className={`mb-1 flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm ${selectedTemplateModality === template.modality ? 'bg-blue-700 text-white' : 'text-slate-700 hover:bg-blue-50'}`}><span className="w-8 rounded bg-white/15 px-1.5 py-1 text-center font-mono text-xs font-bold">{template.modality}</span><span className="truncate">{template.name}</span></button>)}</aside><div className="flex min-h-0 flex-col gap-3 p-5"><div className="grid grid-cols-[110px_1fr] gap-3"><label className="text-xs font-semibold text-slate-500">Modalidade<input value={templateDraft.modality} readOnly className="mt-1 w-full rounded-lg border bg-slate-100 px-3 py-2 font-mono text-sm"/></label><label className="text-xs font-semibold text-slate-500">Nome do modelo<input value={templateDraft.name} onChange={(event) => setTemplateDraft((current) => ({ ...current, name: event.target.value }))} className="mt-1 w-full rounded-lg border px-3 py-2 text-sm outline-none focus:border-blue-500"/></label></div><div className="rounded-lg bg-blue-50 px-3 py-2 text-xs text-blue-700">Variveis disponveis: <b>{'{{PACIENTE}}'}</b>, <b>{'{{ID_PACIENTE}}'}</b>, <b>{'{{MODALIDADE}}'}</b>, <b>{'{{DESCRICAO_EXAME}}'}</b>, <b>{'{{DATA_EXAME}}'}</b> e <b>{'{{INDICACAO}}'}</b>.</div><textarea value={templateDraft.content} onChange={(event) => setTemplateDraft((current) => ({ ...current, content: event.target.value }))} className="min-h-0 flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 p-4 font-mono text-sm leading-6 outline-none focus:border-blue-500"/><div className="flex justify-end"><button disabled={templateBusy || !templateDraft.name.trim() || !templateDraft.content.trim()} onClick={() => void saveTemplate()} className="flex items-center gap-2 rounded-lg bg-blue-700 px-5 py-2.5 text-sm font-semibold text-white disabled:opacity-40"><Save size={15}/>{templateBusy ? 'Salvando...' : 'Salvar modelo'}</button></div></div></div></div></div>}
      {reportStudy && <div className="absolute inset-0 z-[70] flex items-center justify-center bg-slate-950/45 p-6 backdrop-blur-sm" onMouseDown={(event) => { if (event.target === event.currentTarget) setReportStudy(null); }}><div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"><div className="flex items-center border-b border-slate-200 px-6 py-4"><div className="rounded-xl bg-emerald-50 p-2 text-emerald-700"><ClipboardList size={20} /></div><div className="ml-3"><h2 className="font-bold text-slate-900">Laudo radiolgico</h2><p className="text-xs text-slate-500">{formatName(reportStudy.patientName)}  {reportStudy.patientId}  {reportStudy.studyDescription}</p></div><button onClick={() => setReportStudy(null)} className="ml-auto rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X size={18} /></button></div><div className="grid min-h-0 flex-1 md:grid-cols-[220px_1fr]"><aside className="border-r border-slate-200 bg-slate-50 p-5 text-xs"><div className="font-semibold uppercase tracking-wider text-slate-400">Dados do exame</div><dl className="mt-4 space-y-4"><div><dt className="text-slate-400">Paciente</dt><dd className="mt-1 font-semibold text-slate-700">{formatName(reportStudy.patientName)}</dd></div><div><dt className="text-slate-400">Modalidade</dt><dd className="mt-1 font-semibold text-slate-700">{reportStudy.modality}</dd></div><div><dt className="text-slate-400">Accession</dt><dd className="mt-1 font-mono text-slate-700">{reportStudy.accessionNumber}</dd></div><div><dt className="text-slate-400">Data</dt><dd className="mt-1 text-slate-700">{formatRelDate(reportStudy.studyDate)} {formatTime(reportStudy.studyTime)}</dd></div></dl></aside><div className="flex min-h-0 flex-col p-5"><label className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">Descrio e concluso</label><textarea autoFocus value={reportText} onChange={(event) => setReportText(event.target.value)} className="min-h-[360px] flex-1 resize-none rounded-xl border border-slate-200 bg-slate-50 p-4 font-mono text-sm leading-6 text-slate-800 outline-none focus:border-blue-500 focus:ring-4 focus:ring-blue-100" /></div></div><div className="flex items-center justify-end gap-2 border-t border-slate-200 bg-white px-6 py-4"><button onClick={() => setReportStudy(null)} className="rounded-lg px-4 py-2 text-sm font-semibold text-slate-500 hover:bg-slate-100">Cancelar</button><button onClick={() => saveReport('draft')} className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-2 text-sm font-semibold text-blue-700 hover:bg-blue-100"><Save size={15} />Salvar rascunho</button><button onClick={() => saveReport('signed')} disabled={!reportText.trim()} className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"><CheckCircle2 size={15} />Assinar laudo</button></div></div></div>}

      {/*                 Sidebar                 */}
      <div
        className="pacs-worklist-sidebar flex flex-col flex-shrink-0 overflow-hidden transition-all"
        style={{ width: 248, background: 'linear-gradient(180deg,#071d3d 0%,#082f65 42%,#06172f 100%)', borderRight: '1px solid #164e8d', boxShadow: '10px 0 32px rgba(8,47,101,.16)' }}
      >
        {sidebarOpen ? (
          <>
        <div className="grid grid-cols-2 gap-2 px-3 py-3" style={{ borderBottom: '1px solid rgba(148,163,184,.14)' }}>
          <button onClick={() => setWorkspaceMode('worklist')} className={`flex flex-col items-center gap-1.5 rounded-xl px-2 py-2.5 text-[10px] font-semibold transition ${workspaceMode === 'worklist' ? 'bg-blue-500 text-white shadow-lg' : 'bg-white/5 text-blue-200 hover:bg-white/10'}`}><ListChecks size={17} />Worklist</button>
          {canReport && <button onClick={() => setWorkspaceMode('reports')} className={`relative flex flex-col items-center gap-1.5 rounded-xl px-2 py-2.5 text-[10px] font-semibold transition ${workspaceMode === 'reports' ? 'bg-cyan-400 text-slate-950 shadow-lg' : 'bg-white/5 text-blue-200 hover:bg-white/10'}`}><ClipboardList size={17} />Laudos{studies.filter((s) => !reports[s.id]).length > 0 && <span className="absolute right-2 top-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-400 px-1 text-[8px] font-bold text-slate-950">{studies.filter((s) => !reports[s.id]).length}</span>}</button>}
        </div>
        <div className="px-3 py-2.5" style={{ borderBottom: '1px solid #1e293b' }}>
          <div className="flex items-center gap-2 rounded-lg px-2.5 py-1.5" style={{ background: '#1e293b' }}>
            <Search size={13} className="flex-shrink-0" style={{ color: '#64748b' }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Buscar paciente, ID..."
              className="flex-1 min-w-0 bg-transparent text-[12px] focus:outline-none placeholder-slate-500 text-white"
            />
            {search && (
              <button onClick={() => setSearch('')} className="text-slate-500 hover:text-white">
                <X size={11} />
              </button>
            )}
          </div>
        </div>

        {/* Quick stats */}
        <div className="grid grid-cols-3 gap-1.5 px-3 py-3" style={{ borderBottom: '1px solid #1e293b' }}>
          {[
            { label: 'Total',   val: stats.total, accent: false },
            { label: 'Hoje',    val: stats.today, accent: true },
            { label: 'Semana',  val: stats.week,  accent: false },
          ].map(({ label, val, accent }) => (
            <div key={label} className="rounded-lg px-2 py-1.5 text-center" style={{ background: '#1e293b' }}>
              <div className="text-base font-bold" style={{ color: accent ? '#22d3ee' : '#e2e8f0' }}>{val}</div>
              <div className="text-[10px]" style={{ color: '#64748b' }}>{label}</div>
            </div>
          ))}
        </div>

        {/* Date filter */}
        <div className="px-3 py-2.5">
          <div className="text-[10px] font-semibold uppercase tracking-widest mb-2" style={{ color: '#475569' }}>
            Perodo
          </div>
          <div className="space-y-0.5">
            {DATE_FILTERS.map(({ key, label, count }) => (
              <button
                key={key}
                onClick={() => setDateFilter(key)}
                className="w-full flex items-center justify-between rounded-lg px-2.5 py-1.5 text-[12px] transition-colors"
                style={{
                  background: dateFilter === key ? '#1e40af' : 'transparent',
                  color: dateFilter === key ? '#bfdbfe' : '#94a3b8',
                  fontWeight: dateFilter === key ? 600 : 400,
                }}
              >
                <span>{label}</span>
                <span className="rounded-full px-1.5 text-[10px]"
                      style={{ background: dateFilter === key ? '#1d4ed8' : '#1e293b', color: dateFilter === key ? '#bfdbfe' : '#64748b' }}>
                  {count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Modality filter */}
        <div className="px-3 py-2.5" style={{ borderTop: '1px solid #1e293b' }}>
          <div className="text-[10px] font-semibold uppercase tracking-widest mb-2" style={{ color: '#475569' }}>
            Modalidade
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => setModalityFilter('ALL')}
              className="col-span-3 flex items-center justify-between rounded-lg px-2 py-1.5 text-[10px] font-semibold transition-colors"
              style={{
                background: modalityFilter === 'ALL' ? '#334155' : '#1e293b',
                color: modalityFilter === 'ALL' ? '#e2e8f0' : '#64748b',
              }}
            >
              <span className="flex items-center gap-1.5"><Layers size={12} />Todas</span><span>{stats.total}</span>
            </button>
            {DICOM_MODALITIES.map(([mod, name]) => {
              const cnt = mod === 'XR' ? (stats.byMod.CR ?? 0) + (stats.byMod.DX ?? 0) + (stats.byMod.RG ?? 0) : (stats.byMod[mod] ?? 0);
              const c = modColor(mod);
              const active = modalityFilter === mod;
              return (
                <button
                  key={mod}
                  title={`${name}: ${cnt} exame(s)`}
                  onClick={() => setModalityFilter(active ? 'ALL' : mod)}
                  className="flex min-h-12 min-w-0 items-center justify-between gap-1 rounded-xl px-2.5 py-2 text-[10px] font-bold transition-all"
                  style={{
                    background: active ? c.bg : `${c.bg}22`,
                    color: active ? '#fff' : c.light,
                    border: `1px solid ${active ? c.bg : `${c.bg}66`}`,
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2"><ModalityIcon code={mod} size={18} /><span className="truncate">{mod}</span></span>
                  <span className="rounded-full bg-black/15 px-1 opacity-80">{cnt}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Storage */}
        <div className="mt-auto px-3 py-3" style={{ borderTop: '1px solid #1e293b' }}>
          <div className="mb-3 grid grid-cols-2 gap-2">
            <button onClick={() => openPrintCenter('dicom')} className="flex min-h-16 flex-col items-start justify-center gap-1 rounded-xl border border-cyan-300/20 bg-cyan-300/10 px-3 py-2 text-left text-cyan-100 transition hover:bg-cyan-300/20"><Printer size={17} className="text-cyan-300" /><span className="text-[11px] font-semibold leading-4">Impressao DICOM</span></button>
            <button onClick={() => openPrintCenter('paper')} className="flex min-h-16 flex-col items-start justify-center gap-1 rounded-xl border border-emerald-300/20 bg-emerald-300/10 px-3 py-2 text-left text-emerald-100 transition hover:bg-emerald-300/20"><Printer size={17} className="text-emerald-300" /><span className="text-[11px] font-semibold leading-4">Impressao PAPEL</span></button>
          </div>
          <div className="flex items-center justify-between mb-1.5">
            <div className="flex items-center gap-1.5 text-[11px]" style={{ color: '#64748b' }}>
              <HardDrive size={12} />
              Armazenamento
            </div>
            <span className="text-[11px] font-semibold" style={{ color: '#94a3b8' }} title={storageTitle}>
              {formatUsage(storage)}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: '#1e293b' }} title={storageTitle}>
            {/* Ciano = imagens do PACS; cinza = outros dados no mesmo disco; vermelho quando o disco passa de 80%. */}
            <div className="flex h-full transition-all" style={{ width: `${storagePct}%` }}>
              <div className="h-full" style={{ width: storagePct ? `${(imagesPct / storagePct) * 100}%` : 0, background: storagePct > 80 ? '#ef4444' : '#06b6d4' }} />
              <div className="h-full flex-1" style={{ background: storagePct > 80 ? '#f87171' : '#475569' }} />
            </div>
          </div>
          <div className="flex items-center mt-1.5 gap-1" style={{ color: status.running ? '#34d399' : '#f87171' }}>
            <Activity size={11} />
            <span className="text-[10px] font-medium">{status.running ? 'Servidor ativo' : 'Servidor parado'}</span>
          </div>
        </div>
          </>
        ) : (
          /* Collapsed sidebar - icon-only quick filters */
          <div className="flex flex-col items-center gap-2 py-3 px-1 flex-1 overflow-y-auto">
            {Object.entries(stats.byMod).sort((a, b) => b[1] - a[1]).map(([mod, cnt]) => {
              const c = modColor(mod);
              const active = modalityFilter === mod;
              return (
                <button
                  key={mod}
                  onClick={() => setModalityFilter(active ? 'ALL' : mod)}
                  title={`${mod} (${cnt})`}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-[10px] font-bold transition-all flex-shrink-0"
                  style={{
                    background: active ? c.bg : c.light,
                    color: active ? '#fff' : c.text,
                    border: active ? 'none' : `1px solid ${c.bg}33`,
                  }}
                >
                  {mod}
                </button>
              );
            })}
            <button
              onClick={() => setModalityFilter('ALL')}
              title="Todas modalidades"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[10px] font-bold transition-all flex-shrink-0"
              style={{
                background: modalityFilter === 'ALL' ? '#1e40af' : '#1e293b',
                color: modalityFilter === 'ALL' ? '#bfdbfe' : '#64748b',
              }}
            >
              <Layers size={14} />
            </button>
          </div>
        )}
      </div>

      {workspaceMode === 'reports' && <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-slate-50">
        <div className="flex items-center border-b border-slate-200 bg-white px-6 py-5"><div className="rounded-xl bg-emerald-50 p-3 text-emerald-700"><ClipboardList size={22} /></div><div className="ml-3"><h1 className="text-xl font-bold text-slate-900">Central de Laudos</h1><p className="text-xs text-slate-500">Fila de leitura, rascunhos e laudos assinados</p></div><button onClick={() => { void loadTemplates(); setTemplateManagerOpen(true); }} className="ml-auto flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-100"><Settings2 size={15}/>Modelos de laudo</button><div className="ml-3 rounded-full bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-700">{studies.filter((s) => !reports[s.id]).length} aguardando</div></div>
        <div className="grid grid-cols-3 gap-3 border-b border-slate-200 px-6 py-4">{[{ label: 'Aguardando laudo', value: studies.filter((s) => !reports[s.id]).length, icon: Clock3, color: 'text-amber-600 bg-amber-50' }, { label: 'Em elaborao', value: Object.values(reports).filter((r) => r.status === 'draft').length, icon: Save, color: 'text-blue-600 bg-blue-50' }, { label: 'Laudos assinados', value: Object.values(reports).filter((r) => r.status === 'signed').length, icon: CheckCircle2, color: 'text-emerald-600 bg-emerald-50' }].map(({ label, value, icon: Icon, color }) => <div key={label} className="flex items-center rounded-xl border border-slate-200 bg-white p-4 shadow-sm"><div className={`rounded-xl p-2.5 ${color}`}><Icon size={18} /></div><div className="ml-3"><div className="text-2xl font-bold text-slate-900">{value}</div><div className="text-[11px] text-slate-500">{label}</div></div></div>)}</div>
        <div className="flex-1 overflow-auto p-6"><div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"><div className="grid grid-cols-[1.3fr_1.4fr_.7fr_.8fr_110px] gap-4 border-b border-slate-200 bg-slate-50 px-5 py-3 text-[10px] font-semibold uppercase tracking-wider text-slate-400"><span>Paciente</span><span>Exame</span><span>Data</span><span>Status</span><span className="text-right">Ao</span></div>{studies.map((study) => { const report = reports[study.id]; return <div key={study.id} className="grid min-h-16 grid-cols-[1.3fr_1.4fr_.7fr_.8fr_110px] items-center gap-4 border-b border-slate-100 px-5 py-3 text-xs last:border-0 hover:bg-blue-50/30"><div><div className="font-semibold text-slate-800">{formatName(study.patientName)}</div><div className="mt-0.5 text-[10px] text-slate-400">{study.patientId}  {study.accessionNumber}</div></div><div><div className="font-medium text-slate-700">{study.studyDescription}</div><div className="mt-0.5 text-[10px] text-slate-400">{study.modality}  {study.institution || 'CHX Medical Center'}</div></div><div className="text-slate-500">{formatRelDate(study.studyDate)}<div className="text-[10px] text-slate-400">{formatTime(study.studyTime)}</div></div><div><span className={`rounded-full px-2 py-1 text-[10px] font-semibold ${report?.status === 'signed' ? 'bg-emerald-50 text-emerald-700' : report?.status === 'draft' ? 'bg-blue-50 text-blue-700' : 'bg-amber-50 text-amber-700'}`}>{report?.status === 'signed' ? 'Assinado' : report?.status === 'draft' ? 'Rascunho' : 'Aguardando'}</span></div><button onClick={() => openReport(study)} className="rounded-lg bg-blue-700 px-3 py-2 text-[11px] font-semibold text-white hover:bg-blue-800">{report ? 'Abrir laudo' : 'Iniciar laudo'}</button></div>; })}</div></div>
      </div>}

      {/* Main Worklist area */}
      <div className={`${workspaceMode === 'reports' ? 'hidden' : 'flex'} flex-1 flex-col overflow-hidden min-w-0 bg-slate-50`}>

        <div className="flex flex-shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-base font-semibold text-slate-900">Worklist DICOM</h1>
              <span className="rounded-full bg-cyan-50 px-2 py-0.5 text-xs font-semibold text-cyan-700">
                {status.running ? 'SCP online' : 'SCP offline'}
              </span>
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-500">
              {filtered.length} de {studies.length} estudos exibidos
              {modalityFilter !== 'ALL' ? `, modalidade ${modalityFilter}` : ''}
              {search ? `, busca "${search}"` : ''}
            </p>
          </div>

          <div className="ml-auto hidden items-center gap-2 text-xs text-slate-500 md:flex"><span className={`h-2 w-2 rounded-full ${status.running ? 'bg-emerald-500' : 'bg-red-500'}`} />Sincronizado com o servidor local</div>
        </div>

        <div className="pacs-worklist-summary flex-shrink-0 border-b border-[#164e8d] bg-[#071d3d] px-4 py-3">
          <div className="grid grid-cols-2 gap-2 xl:grid-cols-4">
            {[
              { label: 'Total de exames', value: studies.length, icon: FolderOpen, tone: 'bg-sky-950/60 text-cyan-300', card: 'bg-[#0c3858]' },
              { label: 'Pacientes', value: new Set(studies.map((s) => s.patientId)).size, icon: Users, tone: 'bg-cyan-950/60 text-cyan-300', card: 'bg-[#09394a]' },
              { label: 'Imagens armazenadas', value: studies.reduce((sum, s) => sum + s.imageCount, 0), icon: ImageIcon, tone: 'bg-indigo-950/60 text-violet-300', card: 'bg-[#1b2854]' },
              { label: 'Exames urgentes', value: studies.filter((s) => Number.parseInt(s.id, 10) % 3 === 0).length, icon: AlertTriangle, tone: 'bg-slate-950/50 text-amber-400', card: 'bg-[#292934]' },
            ].map(({ label, value, icon: Icon, tone, card }) => <div key={label} className={`flex items-center justify-between rounded-xl border border-white/5 px-4 py-3 shadow-lg ${card}`}><div><div className="text-[9px] font-medium uppercase tracking-[0.16em] text-blue-200/70">{label}</div><div className="mt-1 text-2xl font-bold text-white">{value}</div></div><div className={`rounded-xl p-2.5 ${tone}`}><Icon size={18} /></div></div>)}
          </div>
          <div className="mt-2 rounded-xl border border-cyan-400/10 bg-[#061a31] px-4 py-3">
            <div className="mb-2 flex items-center gap-2 text-xs font-semibold text-white"><Activity size={14} className="text-cyan-300" />Por modalidade</div>
            <div className="grid gap-x-5 gap-y-2 sm:grid-cols-2 xl:grid-cols-5">{Object.entries(stats.byMod).sort((a, b) => b[1] - a[1]).map(([mod, count]) => { const color = modColor(mod); const max = Math.max(...Object.values(stats.byMod), 1); return <div key={mod}><div className="mb-1 flex items-center justify-between text-[10px]"><span className="rounded px-1.5 py-0.5 font-bold text-white" style={{ background: color.bg }}>{mod}</span><span className="font-semibold text-blue-100">{count} exame{count !== 1 ? 's' : ''}</span></div><div className="h-1.5 overflow-hidden rounded-full bg-[#102e49]"><div className="h-full rounded-full bg-cyan-400" style={{ width: `${Math.max(12, count / max * 100)}%` }} /></div></div>; })}</div>
          </div>
        </div>

        {/* Action bar */}
        <div className="pacs-worklist-actions flex min-w-0 items-center gap-1.5 overflow-x-auto overflow-y-hidden px-3 py-2 bg-white flex-shrink-0"
             style={{ borderBottom: '1px solid #e2e8f0' }}>
          {/* Primary action */}
          <button
            onClick={() => firstSelected && onOpenStudy(firstSelected)}
            disabled={!firstSelected}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-white transition-opacity disabled:opacity-40"
            style={{ background: '#2563eb' }}
          >
            <Eye size={14} /> Visualizar
          </button>
          <button
            onClick={clearSelection}
            disabled={!selectedIds.size}
            className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold transition-colors disabled:opacity-40"
            style={{ background: selectedIds.size ? '#dbeafe' : '#f1f5f9', color: selectedIds.size ? '#1d4ed8' : '#475569' }}
          >
            {selectedIds.size ? <CheckSquare2 size={14} /> : <Square size={14} />}
            Limpar selecao
          </button>
          <div className="h-6 w-px mx-1 flex-shrink-0 bg-slate-200" />
          <input ref={fileInputRef} type="file" accept=".dcm,application/dicom" multiple className="hidden" onChange={(event) => void importFiles(event.target.files)} />
          <button disabled={actionBusy} onClick={() => fileInputRef.current?.click()} className="flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-[12px] font-semibold text-blue-700 transition hover:bg-blue-100 disabled:opacity-50"><Plus size={14} /> Importar DICOM</button>
          <div className="relative">
            <button
              disabled={!selectedStudies.length || actionBusy}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setExportMenuPos({ left: Math.max(8, rect.left), top: rect.bottom + 6 });
                setExportMenuOpen((open) => !open);
              }}
              className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-slate-600 transition hover:bg-slate-100 disabled:opacity-40"
            >
              <Download size={14} /> Exportar dados <ChevronDown size={13} />
            </button>
            {exportMenuOpen && selectedStudies.length > 0 && !actionBusy && (
              <div className="fixed z-[100] w-52 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-[12px] font-semibold text-slate-700 shadow-2xl" style={{ left: exportMenuPos.left, top: exportMenuPos.top }}>
                <button onClick={() => void exportSelection('dicom')} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50"><HardDrive size={13} /> Imagens DICOM</button>
                <button onClick={() => void exportSelection('jpeg')} className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50"><ImageIcon size={13} /> Imagens JPEG</button>
              </div>
            )}
          </div>
          <button disabled={!selectedStudies.length || actionBusy || !canDeleteStudies} title={canDeleteStudies ? 'Excluir exames selecionados' : 'Perfil sem permissao para excluir exames'} onClick={() => void deleteSelection()} className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-red-600 transition hover:bg-red-50 disabled:opacity-40"><Trash2 size={14} /> Excluir</button>
          <button disabled={actionBusy} onClick={refreshWorklist} className="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-semibold text-slate-600 transition hover:bg-slate-100 disabled:opacity-40"><RefreshCw size={14} className={actionBusy ? 'animate-spin' : ''} /> Atualizar</button>

          <div className="mx-2 hidden min-w-[180px] max-w-xl flex-1 items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 xl:flex">
            <Search size={14} className="text-slate-400" />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar por paciente, ID, accession ou exame" className="min-w-0 flex-1 bg-transparent text-[12px] text-slate-700 outline-none placeholder:text-slate-400" />
            {search && <button onClick={() => setSearch('')} className="text-slate-400 hover:text-slate-700"><X size={13} /></button>}
          </div>

          {/* Sort */}
          <div className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] flex-shrink-0"
               style={{ background: '#f1f5f9', color: '#64748b' }}>
            <Layers size={13} />
            <select
              value={`${sortCol}-${sortDir}`}
              onChange={(e) => {
                const [col, dir] = e.target.value.split('-') as [typeof sortCol, typeof sortDir];
                setSortCol(col); setSortDir(dir);
              }}
              className="bg-transparent text-[12px] focus:outline-none cursor-pointer"
            >
              <option value="date-desc">Data </option>
              <option value="date-asc">Data </option>
              <option value="name-asc">Nome A-Z</option>
              <option value="name-desc">Nome Z-A</option>
              <option value="modality-asc">Modalidade</option>
            </select>
          </div>

          {/* View toggle */}
          <div className="flex rounded-lg overflow-hidden flex-shrink-0" style={{ border: '1px solid #e2e8f0' }}>
            <button
              onClick={() => setViewMode('list')}
              className="flex items-center px-2.5 py-1.5 transition-colors"
              style={{ background: viewMode === 'list' ? '#1e293b' : 'white', color: viewMode === 'list' ? 'white' : '#64748b' }}
            >
              <LayoutList size={15} />
            </button>
            <button
              onClick={() => setViewMode('grid')}
              className="flex items-center px-2.5 py-1.5 transition-colors"
              style={{ background: viewMode === 'grid' ? '#1e293b' : 'white', color: viewMode === 'grid' ? 'white' : '#64748b' }}
            >
              <LayoutGrid size={15} />
            </button>
          </div>
        </div>

        {/* Column headers (list mode only) */}
        {viewMode === 'list' && (
          <div className="flex items-center gap-3 px-4 py-1.5 flex-shrink-0"
               style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
            <div className="w-16 flex-shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Prior.</div>
            <SortHeader label="Paciente" col="name" sortCol={sortCol} sortDir={sortDir} onSort={sortBy} className="w-44 flex-shrink-0" />
            <div className="hidden w-28 flex-shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-400 md:block">PID / Accession</div>
            <div className="w-12 flex-shrink-0 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Mod.</div>
            <SortHeader label="Estudo" col="modality" sortCol={sortCol} sortDir={sortDir} onSort={sortBy} className="flex-1 hidden sm:flex" />
            <div className="w-14 flex-shrink-0 text-right text-[11px] font-medium text-slate-400 hidden lg:block">Sries</div>
            <SortHeader label="Data" col="date" sortCol={sortCol} sortDir={sortDir} onSort={sortBy} className="w-14 flex-shrink-0 justify-end" />
            <div className="hidden w-24 flex-shrink-0 text-[11px] font-medium text-slate-400 xl:block">Status</div>
            <div className="w-16 flex-shrink-0" />
          </div>
        )}

        {/* Study list / grid */}
        <div
          ref={listScrollRef}
          onScroll={(e) => setListScrollTop(e.currentTarget.scrollTop)}
          className="flex-1 overflow-y-auto overflow-x-hidden bg-white"
          style={{ minWidth: 0 }}
        >
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-full text-slate-400">
              <Search size={36} className="mb-3 opacity-20" />
              <p className="text-sm font-medium">Nenhum estudo encontrado</p>
              <button onClick={() => { setSearch(''); setDateFilter('ALL'); setModalityFilter('ALL'); }}
                      className="mt-2 text-xs text-blue-500 hover:underline">
                Limpar filtros
              </button>
            </div>
          ) : viewMode === 'list' ? (
            <div className="min-h-full divide-y divide-slate-100">
              {listTopPad > 0 && <div style={{ height: listTopPad }} />}
              {visibleStudies.map((study) => (
                <StudyRow
                  key={study.id}
                  study={study}
                  selected={selectedIds.has(study.id)}
                  fav={favorites.has(study.id)}
                  reportStatus={reports[study.id]?.status ?? 'pending'}
                  onSelect={() => toggleSelect(study.id)}
                  onFav={(e) => toggleFav(study.id, e)}
                  onOpen={() => onOpenStudy(study)}
                />
              ))}
              {listBottomPad > 0 && <div style={{ height: listBottomPad }} />}
            </div>
          ) : (
            <div className="p-4" style={{ display: 'grid', gap: 12, gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
              {filtered.map((study) => (
                <StudyCard
                  key={study.id}
                  study={study}
                  selected={selectedIds.has(study.id)}
                  seriesList={series}
                  onSelect={() => toggleSelect(study.id)}
                  onOpen={() => onOpenStudy(study)}
                />
              ))}
            </div>
          )}
        </div>

        {/* Status bar */}
        <div className="flex items-center justify-between px-4 py-2 flex-shrink-0 text-[11px]"
             style={{ background: 'white', borderTop: '1px solid #e2e8f0', color: '#94a3b8' }}>
          <div className="flex items-center gap-4">
            <span><b className="text-slate-600">{filtered.length}</b> estudo{filtered.length !== 1 ? 's' : ''}</span>
            {selectedIds.size > 0 && (
              <span className="font-semibold" style={{ color: '#2563eb' }}>
                1 selecionado
              </span>
            )}
          </div>
          <div className="flex items-center gap-4">
            <span title={storageTitle}>Armazenamento: {formatUsage(storage)}</span>
            <span style={{ color: status.running ? '#10b981' : '#ef4444', fontWeight: 600 }}>
              {status.running ? ' Online' : ' Offline'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

//     Small helpers                                                             

function SortHeader({ label, col, sortCol, sortDir, onSort, className = '' }: {
  label: string; col: 'date' | 'name' | 'modality';
  sortCol: string; sortDir: 'asc' | 'desc';
  onSort: (c: 'date' | 'name' | 'modality') => void;
  className?: string;
}) {
  const active = sortCol === col;
  return (
    <button
      onClick={() => onSort(col)}
      className={`flex items-center gap-0.5 text-[11px] font-medium transition-colors ${className}`}
      style={{ color: active ? '#2563eb' : '#94a3b8' }}
    >
      {label}
      {active
        ? sortDir === 'asc' ? <ChevronUp size={11} /> : <ChevronDown size={11} />
        : null}
    </button>
  );
}


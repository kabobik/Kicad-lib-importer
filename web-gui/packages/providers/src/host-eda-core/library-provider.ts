import type {
  KiCadLibraryPayload,
  LibraryFieldDef,
  LibraryProvider,
  LibraryRecord,
} from '@kicad-web-gui/protocol';
import { EdaCoreClient, EdaCoreConfigError } from './client';

interface RemoteLibraryResponse {
  fields?: LibraryFieldDef[];
  records?: Array<{
    id: string;
    name: string;
    refPrefix?: string;
    symbolLibId?: string;
    footprintLibId?: string;
    fields?: Record<string, string>;
    symbolData?: string;
    footprintData?: string;
    symbolSvg?: string;
    footprintSvg?: string;
  }>;
}

const DEFAULT_REMOTE_FIELDS: LibraryFieldDef[] = [
  { id: 'Description', label: 'Description', groupable: false, defaultVisible: true },
  { id: 'Part Number', label: 'Part Number', groupable: false, defaultVisible: true },
  { id: 'ElementType', label: 'ElementType', groupable: true, defaultVisible: false },
  { id: 'ElementSubType', label: 'ElementSubType', groupable: true, defaultVisible: false },
  { id: 'Type', label: 'Type', groupable: true, defaultVisible: false },
  { id: 'Power/Voltage', label: 'Power/Voltage', groupable: true, defaultVisible: false },
];

export class EdaCoreLibraryProvider implements LibraryProvider {
  readonly id = 'eda-core-library';
  readonly label = 'EDA Core Library';
  readonly scope = 'remote' as const;

  private readonly cache = new Map<
    string,
    {
      record: LibraryRecord;
      symbolData?: string;
      footprintData?: string;
      symbolSvg?: string;
      footprintSvg?: string;
    }
  >();

  constructor(private readonly client: EdaCoreClient) {
    if (!client.libraryQueryPath) {
      throw new EdaCoreConfigError('EDA Core libraryQuery endpoint is not configured.');
    }
  }

  async listFields(): Promise<LibraryFieldDef[]> {
    return DEFAULT_REMOTE_FIELDS.map((f) => ({ ...f }));
  }

  async query(
    params: { search?: string; filters?: Record<string, string>; limit?: number },
    signal?: AbortSignal,
  ): Promise<LibraryRecord[]> {
    const base = this.client.libraryQueryPath;
    if (!base) {
      throw new EdaCoreConfigError('EDA Core libraryQuery endpoint is not configured.');
    }
    const qs = new URLSearchParams();
    if (params.search) qs.set('q', params.search);
    if (typeof params.limit === 'number' && params.limit > 0) {
      qs.set('limit', String(params.limit));
    }
    if (params.filters) {
      for (const [k, v] of Object.entries(params.filters)) {
        if (v) qs.set(`filter[${k}]`, v);
      }
    }
    const suffix = qs.toString();
    const url = suffix ? `${base}${base.includes('?') ? '&' : '?'}${suffix}` : base;
    const data = await this.client.readJson<RemoteLibraryResponse>(url, signal);
    const items = Array.isArray(data.records) ? data.records : [];

    const results: LibraryRecord[] = [];
    for (const item of items) {
      const record: LibraryRecord = {
        id: item.id,
        providerId: this.id,
        name: item.name,
        refPrefix: item.refPrefix || 'U',
        symbolLibId: item.symbolLibId,
        footprintLibId: item.footprintLibId,
        fields: item.fields ? { ...item.fields } : {},
      };
      this.cache.set(record.id, {
        record,
        symbolData: item.symbolData,
        footprintData: item.footprintData,
        symbolSvg: item.symbolSvg,
        footprintSvg: item.footprintSvg,
      });
      results.push(record);
    }
    return results;
  }

  async getPreview(
    recordId: string,
    signal?: AbortSignal,
  ): Promise<{ symbolSvg?: string; footprintSvg?: string }> {
    const cached = this.cache.get(recordId);
    if (cached && (cached.symbolSvg || cached.footprintSvg)) {
      return {
        symbolSvg: cached.symbolSvg,
        footprintSvg: cached.footprintSvg,
      };
    }
    await this.query({ search: recordId, limit: 1 }, signal);
    const refreshed = this.cache.get(recordId);
    return {
      symbolSvg: refreshed?.symbolSvg,
      footprintSvg: refreshed?.footprintSvg,
    };
  }

  async resolvePayload(recordId: string, signal?: AbortSignal): Promise<KiCadLibraryPayload> {
    let entry = this.cache.get(recordId);
    if (!entry) {
      await this.query({ search: recordId, limit: 1 }, signal);
      entry = this.cache.get(recordId);
    }
    if (!entry) {
      throw new Error(`EDA Core library record not found: ${recordId}`);
    }
    const { record } = entry;
    return {
      recordId: record.id,
      name: record.name,
      refPrefix: record.refPrefix,
      symbolLibId: record.symbolLibId,
      footprintLibId: record.footprintLibId,
      fields: { ...record.fields },
      symbolData: entry.symbolData,
      footprintData: entry.footprintData,
    };
  }
}

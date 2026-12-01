import { beforeEach, expect, it, vi } from 'vitest';
import type { DataFeature } from '@gsbio/engine';

vi.mock('../../wasm/resistanceCompute', () => ({ rasterizeGeojson: vi.fn(), runPipelineBrowser: vi.fn() }));
vi.mock('../../wasm/geotiffFetch', () => ({ fetchRaster: vi.fn() }));
vi.mock('../../auth', () => ({ fetchWithAuth: vi.fn() }));

import { rasterizeGeojson, type ResistanceParams } from '../../wasm/resistanceCompute';
import { fetchRaster } from '../../wasm/geotiffFetch';
import { fetchWithAuth } from '../../auth';
import { bngToWgs84LngLat } from '../../utils/projections';
import { ingestResistanceData } from './resistancePipeline';

beforeEach(() => vi.resetAllMocks());

it('requires explicit building heights and passes them to rasterization', async () => {
  const extent = { m: 2, n: 2, pixw: 1, xmin: 300000, ymin: 60000, xmax: 300002, ymax: 60002 };
  const dtm = new Float32Array([100, 100, 100, 100]);
  const dsm = new Float32Array([120, 130, NaN, 100]);
  vi.mocked(fetchRaster).mockImplementation(async url => ({
    data: url === 'dtm' ? dtm : url === 'dsm' ? dsm : new Float32Array(4).fill(4), m: 2, n: 2,
  }));
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({
    type: 'FeatureCollection', features: [{
      type: 'Feature', properties: { value: 30 }, geometry: {
        type: 'Polygon', coordinates: [[[300000,60001],[300002,60001],[300002,60002],[300000,60002],[300000,60001]]],
      },
    }],
  })));
  vi.mocked(rasterizeGeojson).mockImplementation(async (collection) => {
    if (!collection.features.length) return new Float32Array(4);
    return collection.features.length
      ? new Float32Array([1, 30, 1, 0]) : new Float32Array(4);
  });
  const candidate: DataFeature = {
    id: 'candidate', category: 'Building', label: '', visible: true, geometryKind: 'polygon',
    data: { height: 1 },
    geojson: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [
      [[300000,60000],[300001,60000],[300001,60002],[300000,60002],[300000,60000]]
        .map(([x, y]) => bngToWgs84LngLat(x, y)),
    ] } },
  };
  const params: ResistanceParams = {
    road_buffer: 200, road_resmax: 10, road_xmax: 5,
    river_buffer: 10, river_resmax: 2000, river_xmax: 4,
    landscape_rankmax: 8, landscape_resmax: 100, landscape_xmax: 5,
    linear_buffer: 10, linear_rankmax: 4, linear_resmax: 22000, linear_xmax: 3,
    lamp_resmax: 1e8, lamp_xmax: 1, lamp_ext: 100, pixw: 1, nrows: 2, ncols: 2,
  };
  const { pipelineInput } = await ingestResistanceData({
    rawTifs: { dtm: 'dtm', dsm: 'dsm', landscape_conductance: 'conductance' },
    rawGeojson: { buildings: 'buildings' }, features: [candidate], extent, params,
  });
  expect([...pipelineInput.buildings]).toEqual([1, 30, 1, 0]);
  const supplied = vi.mocked(rasterizeGeojson).mock.calls.find(([features]) => features.features.some(feature => feature.properties.height === 1));
  expect(supplied?.[0].features[1].properties.value).toBe(1);
});

it.each([{}, { value: 0 }, { value: -1 }, { value: null }])('rejects invalid source building heights: %j', async properties => {
  vi.mocked(fetchRaster).mockResolvedValue({ data: new Float32Array(4), m: 2, n: 2 });
  vi.mocked(fetchWithAuth).mockResolvedValue(new Response(JSON.stringify({
    type: 'FeatureCollection', features: [{ type: 'Feature', properties, geometry: {
      type: 'Polygon', coordinates: [[[0,0],[1,0],[1,1],[0,0]]],
    } }],
  })));
  vi.mocked(rasterizeGeojson).mockResolvedValue(new Float32Array(4));
  await expect(ingestResistanceData({
    rawTifs: { dtm: 'dtm', dsm: 'dsm', landscape_conductance: 'conductance' },
    rawGeojson: { buildings: 'buildings' }, features: [],
    extent: { m: 2, n: 2, pixw: 1, xmin: 0, ymin: 0, xmax: 2, ymax: 2 },
    params: {} as ResistanceParams,
  })).rejects.toThrow('requires a finite positive properties.value height');
});

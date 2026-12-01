import type { DataFeature, ResultLayerEntry } from '@gsbio/engine';
import { wgs84ToBng } from '../../utils/projections';
import { plotRaster, encodeGeoTiff, type RasterPlotSpec } from '@gsbio/engine';
import { runPipelineBrowser, rasterizeGeojson, type ResistanceParams, type ResistanceResult } from '../../wasm/resistanceCompute';
import { fetchRaster } from '../../wasm/geotiffFetch';
import { fetchWithAuth } from '../../auth';
import type { RasterGrid, VectorFeatureCollection } from 'mini-connectivity';

export type LogFn = (level: 'info' | 'warning' | 'error', message: string) => void;
export type ProgressFn = (fraction: number, label: string) => void;

export interface StoredTotalRes {
  data: Float32Array;
  extent: {
    m: number;
    n: number;
    pixw: number;
    xmin: number;
    ymin: number;
    xmax: number;
    ymax: number;
  };
}

type Extent = {
  m: number;
  n: number;
  pixw: number;
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
};

const LAMP_CATEGORIES = new Set(['Lights', 'LightSequence']);
const RESISTANCE_CATEGORIES = new Set(['Road', 'River', 'Building', 'GenericResistance']);

function bngToPixel(
  easting: number, northing: number,
  extent: { xmin: number; ymax: number; pixw: number },
): [number, number] {
  const col = (easting - extent.xmin) / extent.pixw;
  const row = (extent.ymax - northing) / extent.pixw;
  return [col, row];
}

async function fetchGeojson(url: string): Promise<string> {
  const res = await fetchWithAuth(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  return res.text();
}

function mergeGeojson(serverGj: string, browserGj: string): string {
  if (!browserGj) return serverGj;
  if (!serverGj) return browserGj;
  try {
    const server = JSON.parse(serverGj);
    const browser = JSON.parse(browserGj);
    server.features.push(...(browser.features ?? []));
    return JSON.stringify(server);
  } catch {
    return serverGj || browserGj;
  }
}

function projectCoordsToBng(coords: unknown): unknown {
  if (typeof (coords as number[])?.[0] === 'number' && typeof (coords as number[])?.[1] === 'number') {
    const [lng, lat] = coords as [number, number];
    const [easting, northing] = wgs84ToBng(lat, lng);
    return [easting, northing];
  }
  return (coords as unknown[]).map(projectCoordsToBng);
}

function featuresToGeojsonCollection(features: DataFeature[], layer: string): string {
  const geojsonFeatures = features.map(f => {
    const gj = (f.geojson ?? {}) as { geometry?: { type: string; coordinates: unknown } | undefined };
    const props: Record<string, unknown> = { layer, ...((f.data as Record<string, unknown>) ?? {}) };
    const projectedGeom = gj?.geometry
      ? { type: gj.geometry.type, coordinates: projectCoordsToBng(gj.geometry.coordinates) }
      : null;
    return { type: 'Feature', geometry: projectedGeom, properties: props };
  });
  return JSON.stringify({ type: 'FeatureCollection', features: geojsonFeatures });
}

type ResistanceVectorLayer = 'roads' | 'rivers' | 'buildings' | 'generic_resistance';

function prepareVectorFeatures(geojson: string, layer: ResistanceVectorLayer): VectorFeatureCollection {
  const collection: GeoJSON.FeatureCollection = JSON.parse(geojson);
  return {
    type: 'FeatureCollection',
    features: collection.features.map(({ geometry, properties }) => {
      if (!geometry || !('coordinates' in geometry) ||
          !['Polygon', 'MultiPolygon', 'LineString', 'MultiLineString'].includes(geometry.type)) {
        throw new Error(`Unsupported geometry for ${layer}: ${geometry?.type ?? 'missing'}`);
      }
      const attributes = properties ?? {};
      let value = 1;
      if (layer === 'buildings') {
        value = attributes.height ?? attributes.value;
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error('Building feature requires a finite positive properties.value height.');
        }
      } else if (layer === 'generic_resistance') {
        value = attributes.resistanceValue ?? attributes.value ?? 100;
      }
      return {
        type: 'Feature',
        properties: { ...attributes, value },
        geometry: geometry as VectorFeatureCollection['features'][number]['geometry'],
      };
    }),
  };
}

async function rasterizeBuildings(
  features: VectorFeatureCollection, grid: RasterGrid, dtm: Float32Array, dsm: Float32Array,
): Promise<Float32Array> {
  const measured = features.features.filter(feature => feature.properties.useSurfaceHeight === true);
  const explicit = features.features.filter(feature => feature.properties.useSurfaceHeight !== true);
  const heights = await rasterizeGeojson({ ...features, features: explicit }, grid);
  if (measured.length === 0) return heights;
  const footprint = await rasterizeGeojson({ ...features, features: measured }, grid);
  for (let i = 0; i < heights.length; i++) {
    if (footprint[i] > 0 && heights[i] === 0) heights[i] = Math.max(0, dsm[i] - dtm[i]);
  }
  return heights;
}

export function extractLampCoords(features: DataFeature[], extent: Extent): Float32Array | null {
  const coords: number[] = [];
  const pushLamp = (easting: number, northing: number, h: number): void => {
    const [col, row] = bngToPixel(easting, northing, extent);
    if (!Number.isFinite(col) || !Number.isFinite(row)) return;
    if (col < 0 || col >= extent.n || row < 0 || row >= extent.m) return;
    coords.push(col, row, h);
  };

  for (const f of features) {
    const gj = f.geojson as unknown as {
      type: string;
      geometry?: { type: string; coordinates: unknown };
    };
    const geom = gj?.geometry;
    if (!geom) continue;
    const height = (f.data?.height as number) ?? 0;

    if (geom.type === 'Point') {
      const [lng, lat] = geom.coordinates as [number, number];
      const [easting, northing] = wgs84ToBng(lat, lng);
      pushLamp(easting, northing, height);
    } else if (geom.type === 'MultiPoint') {
      const pts = geom.coordinates as [number, number][];
      const heights = f.data?.heights as number[] | undefined;
      for (let i = 0; i < pts.length; i++) {
        const [lng, lat] = pts[i]!;
        const [easting, northing] = wgs84ToBng(lat, lng);
        pushLamp(easting, northing, heights?.[i] ?? height);
      }
    } else if (geom.type === 'LineString') {
      const spacing = (f.data?.spacing as number) ?? 50;
      const ring = geom.coordinates as [number, number][];
      for (let i = 0; i < ring.length - 1; i++) {
        const [e1, n1] = wgs84ToBng(ring[i][1], ring[i][0]);
        const [e2, n2] = wgs84ToBng(ring[i + 1][1], ring[i + 1][0]);
        const dx = e2 - e1;
        const dy = n2 - n1;
        const segLen = Math.sqrt(dx * dx + dy * dy);
        const nPoints = Math.max(1, Math.floor(segLen / spacing));
        for (let p = 1; p <= nPoints; p++) {
          const t = p / nPoints;
          pushLamp(e1 + t * dx, n1 + t * dy, height);
        }
      }
    }
  }
  if (coords.length === 0) return null;
  return new Float32Array(coords);
}

/**
 * The clean data bundle consumed by {@link computeResistancePipeline}.
 *
 * All rasters are passed as pre-fetched, pre-rasterized Float32Arrays.
 * Roads and rivers are binary masks (0 or 1). Buildings carries height
 * values (0 = no building, > 0 = building height in metres). Generic
 * resistance carries scalar resistance values. Lamps are [col, row, height_m,
 * ...] triples in pixel coordinates of the DTM/DSM grid.
 */
export interface ResistancePipelineInput {
  roads: Float32Array;
  rivers: Float32Array;
  buildings: Float32Array;
  genericResistance: Float32Array;
  dtm: Float32Array;
  dsm: Float32Array;
  landscapeConductance: Float32Array;
  lamps: Float32Array;
  /**
   * Pre-computed light map (irradiance raster) already aligned to the
   * DTM/DSM grid. When present, the pipeline skips the raycasted irradiance
   * and derives lamp resistance by normalising this map (see
   * `runPipelineBrowser`).
   */
  lightmap?: Float32Array;
  /** All resistance parameters, fully populated. No defaults are applied. */
  params: ResistanceParams;
}

/**
 * Parameters for {@link ingestResistanceData} — everything needed to fetch
 * server data, merge it with user-drawn features, and rasterize into the
 * data bundle that the pipeline consumes.
 */
export interface DataIngestionInput {
  /** URL map returned by the server's resistance stage (keys: dtm, dsm, landscape_conductance). */
  rawTifs: Record<string, string>;
  /** URL map returned by the server (keys: roads, rivers, buildings, generic_resistance). */
  rawGeojson: Record<string, string> | undefined;
  /** All features on the map (roost, lamps, drawn resistance features). */
  features: DataFeature[];
  /** Raster extent in British National Grid coordinates. */
  extent: Extent;
  /** Fully populated resistance parameters. No defaults will be applied. */
  params: ResistanceParams;
  /** Optional pre-computed light map aligned to the raster extent. */
  lightmap?: Float32Array;
  onProgress?: ProgressFn;
}

/**
 * Fetches server rasters and vectors, merges them with user-drawn features
 * (reprojecting drawn geometries from WGS84 to BNG), rasterizes all vector
 * layers, and returns a clean {@link ResistancePipelineInput} bundle ready
 * for the resistance computation.
 */
export async function ingestResistanceData(
  input: DataIngestionInput,
): Promise<{
  pipelineInput: ResistancePipelineInput;
  coverageMask: Uint8Array;
  extractedLampCount: number;
}> {
  const { rawTifs, rawGeojson, features, extent, params, lightmap, onProgress } = input;

  // Vector rasterization assumes square pixels (a single `pixw` for both axes).
  // Fail loudly if the server hands back a non-square grid rather than silently
  // misplacing roads/lamps.
  const pixwX = extent.n > 0 ? (extent.xmax - extent.xmin) / extent.n : 0;
  const pixwY = extent.m > 0 ? (extent.ymax - extent.ymin) / extent.m : 0;
  const pixwScale = Math.max(Math.abs(pixwX), Math.abs(pixwY));
  if (pixwScale > 0 && Math.abs(pixwX - pixwY) > 1e-6 * pixwScale) {
    throw new Error(
      `Raster grid is not square (pixel width ${pixwX.toFixed(4)} != pixel height ${pixwY.toFixed(4)}); cannot rasterize vector features.`,
    );
  }

  const size = extent.m * extent.n;

  onProgress?.(0.05, 'Fetching DTM/DSM/Landscape conductance...');

  const rasterKeys = ['dtm', 'dsm', 'landscape_conductance'] as const;
  const rasters: Record<string, Float32Array> = {};

  const rasterResults = await Promise.all(
    rasterKeys.map(async (k) => {
      const url = rawTifs[k];
      if (!url) return { k, data: new Float32Array(size) };
      const d = await fetchRaster(url);
      return { k, data: d.data };
    }),
  );
  for (const { k, data } of rasterResults) {
    rasters[k] = data;
  }

  const coverageMask = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    coverageMask[i] = Number.isFinite(rasters['dtm'][i]) ? 1 : 0;
  }

  onProgress?.(0.12, 'Fetching vector features...');

  const geojsonLayers: Record<string, string> = {};
  const gjNames = ['roads', 'rivers', 'buildings', 'generic_resistance'] as const;

  if (rawGeojson) {
    await Promise.all(
      gjNames.map(async (name) => {
        const url = rawGeojson[name];
        if (url) {
          geojsonLayers[name] = await fetchGeojson(url);
        }
      }),
    );
  }

  const drawnByLayer: Record<string, DataFeature[]> = {};
  const lampFeatures: DataFeature[] = [];

  for (const f of features) {
    if (LAMP_CATEGORIES.has(f.category)) {
      lampFeatures.push(f);
      continue;
    }
    if (!RESISTANCE_CATEGORIES.has(f.category)) continue;
    const cat = f.category.toLowerCase();
    const mapped = cat === 'genericresistance' ? 'generic_resistance' : `${cat}s`;
    if (!drawnByLayer[mapped]) drawnByLayer[mapped] = [];
    drawnByLayer[mapped].push(f);
  }

  for (const name of gjNames) {
    const drawnGj = drawnByLayer[name]?.length ? featuresToGeojsonCollection(drawnByLayer[name], name) : '';
    geojsonLayers[name] = mergeGeojson(geojsonLayers[name] ?? '', drawnGj);
  }

  const grid = { nrows: extent.m, ncols: extent.n, xmin: extent.xmin, ymax: extent.ymax, cellsize: extent.pixw };
  const empty = '{"type":"FeatureCollection","features":[]}';
  const vectorFeatures = (layer: ResistanceVectorLayer) => prepareVectorFeatures(geojsonLayers[layer] || empty, layer);

  onProgress?.(0.20, 'Rasterizing road features...');
  const roadBinary = await rasterizeGeojson(vectorFeatures('roads'), grid);

  onProgress?.(0.30, 'Rasterizing river features...');
  const riverBinary = await rasterizeGeojson(vectorFeatures('rivers'), grid);

  onProgress?.(0.40, 'Rasterizing building features...');
  const buildingMask = await rasterizeBuildings(vectorFeatures('buildings'), grid, rasters.dtm, rasters.dsm);

  onProgress?.(0.50, 'Rasterizing generic resistance...');
  const genericRes = await rasterizeGeojson(vectorFeatures('generic_resistance'), grid);

  onProgress?.(0.55, 'Extracting lamp coordinates...');

  const lampCoords = extractLampCoords(lampFeatures, extent);
  const lamps = lampCoords ? lampCoords : new Float32Array(0);
  const extractedLampCount = lampCoords ? lampCoords.length / 3 : 0;

  return {
    pipelineInput: {
      roads: roadBinary,
      rivers: riverBinary,
      buildings: buildingMask,
      genericResistance: genericRes,
      dtm: rasters['dtm'],
      dsm: rasters['dsm'],
      landscapeConductance: rasters['landscape_conductance'],
      lamps,
      ...(lightmap ? { lightmap } : {}),
      params,
    },
    coverageMask,
    extractedLampCount,
  };
}

/**
 * Runs the full resistance pipeline on the provided data bundle.
 *
 * This is a pure function with no side effects: all inputs are pre-fetched
 * and pre-rasterized. The caller is responsible for data ingestion via
 * {@link ingestResistanceData}.
 */
export async function computeResistancePipeline(input: ResistancePipelineInput): Promise<ResistanceResult> {
  const result = await runPipelineBrowser(
    input.roads,
    input.rivers,
    input.buildings,
    input.dtm,
    input.dsm,
    input.genericResistance,
    input.lamps,
    input.landscapeConductance,
    input.params,
    input.lightmap,
  );
  return result;
}

export function applyMask(data: Float32Array, mask: Uint8Array): Float32Array {
  const result = new Float32Array(data);
  for (let i = 0; i < result.length; i++) {
    if (mask[i] === 0) result[i] = NaN;
  }
  return result;
}

export async function buildResistanceResultLayers(
  result: ResistanceResult,
  coverageMask: Uint8Array,
  extent: Extent,
): Promise<ResultLayerEntry[]> {
  const bngExtent: [number, number, number, number] = [extent.xmin, extent.ymin, extent.xmax, extent.ymax];
  const { m, n } = extent;

  const layers: ResultLayerEntry[] = [];

  const addLayer = async (id: string, name: string, data: Float32Array, scale: 'linear' | 'log' = 'linear') => {
    const masked = applyMask(data, coverageMask);
    const grid = { data: masked, width: n, height: m, crs: 'EPSG:27700' as const, bounds: bngExtent };
    const spec: RasterPlotSpec = { palette: 'magma', scale, label: name, colorbar: { side: 'right' } };
    const plotted = await plotRaster(grid, spec);
    const alphaPlotted = await plotRaster(grid, { ...spec, alphaRamp: true });
    const tif = new Uint8Array(
      encodeGeoTiff({ data: masked, width: n, height: m }, { bounds: bngExtent }),
    );
    layers.push({
      id,
      name,
      envelope: { kind: 'image', url: plotted.url, bounds: plotted.boundsWgs84 },
      envelopeMasked: { kind: 'image', url: alphaPlotted.url, bounds: alphaPlotted.boundsWgs84 },
      raw: { filename: `${id}.tif`, bytes: tif },
    });
  };

  await addLayer('road_res', 'Road Resistance', result.roadRes);
  await addLayer('river_res', 'River Resistance', result.riverRes);
  await addLayer('linear_res', 'Linear Resistance', result.linearRes);
  await addLayer('lamp_res', 'Lamp Resistance', result.lampRes);
  await addLayer('log_lamp_res', 'Log Lamp Resistance', result.lampRes, 'log');
  await addLayer('generic_res', 'Generic Resistance', result.genericRes);
  await addLayer('soft_surf', 'Soft Surface', result.softSurf);
  await addLayer('hard_surf', 'Hard Surface', result.hardSurf);
  await addLayer('total_res', 'Total Resistance', result.totalRes);
  await addLayer('landscape_res', 'Landscape Resistance', result.landscapeRes);
  await addLayer('log_total_res', 'Log Total Resistance', result.totalRes, 'log');

  return layers;
}

export function encodeTotalResistance(res: StoredTotalRes): {
  extent: StoredTotalRes['extent'];
  data_base64: string;
} {
  const bytes = new Uint8Array(res.data.buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return { extent: res.extent, data_base64: btoa(binary) };
}

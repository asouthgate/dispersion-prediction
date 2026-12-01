import {
  rasterizeGeojsonAsync,
  runResistancePipelineBrowserAsync,
  type RasterGrid,
  type VectorFeatureCollection,
} from 'mini-connectivity';
import template from '../models/horseshoeBat/horseshoe-bat-model.json';

export interface ResistanceParams {
  road_buffer: number;
  road_resmax: number;
  road_xmax: number;
  river_buffer: number;
  river_resmax: number;
  river_xmax: number;
  landscape_rankmax: number;
  landscape_resmax: number;
  landscape_xmax: number;
  linear_buffer: number;
  linear_rankmax: number;
  linear_resmax: number;
  linear_xmax: number;
  lamp_resmax: number;
  lamp_xmax: number;
  lamp_ext: number;
  pixw: number;
  nrows: number;
  ncols: number;
}

export interface ResistanceResult {
  totalRes: Float32Array;
  lampRes: Float32Array;
  roadRes: Float32Array;
  riverRes: Float32Array;
  landscapeRes: Float32Array;
  linearRes: Float32Array;
  genericRes: Float32Array;
  softSurf: Float32Array;
  hardSurf: Float32Array;
  nrows: number;
  ncols: number;
}

export async function rasterizeGeojson(
  features: VectorFeatureCollection, grid: RasterGrid,
): Promise<Float32Array> {
  if (features.features.length === 0) return new Float32Array(grid.nrows * grid.ncols);
  return Float32Array.from(await rasterizeGeojsonAsync(features, grid));
}

function distanceResponse(
  input: string, cutoff: number, baseRange: [number, number],
  exponent: number, scale: number, offset: number, above: number, whenEmpty: string,
) {
  return {
    input,
    operations: [
      { op: 'distance', parameters: { units: 'metres', when_empty: whenEmpty } },
      { op: 'power_response', parameters: {
        input_range: [0, cutoff], base_range: baseRange, exponent, scale, offset, above,
      } },
    ],
  };
}

function vegetationResistance(interval: string, rank: number, params: ResistanceParams) {
  const base = rank / (2 * params.linear_rankmax);
  const response = distanceResponse(
    'nodes.surfaces.translucent', params.linear_buffer, [base, base + 0.5],
    params.linear_xmax, params.linear_resmax, 1,
    (base + 0.5) ** params.linear_xmax * params.linear_resmax + 2, 'infinity',
  );
  return {
    ...response,
    operations: [
      { op: 'discrete_map', parameters: { intervals: { [interval]: 1 }, unmatched: 0 } },
      ...response.operations,
    ],
  };
}

function resistanceModel(params: ResistanceParams, useLightmap: boolean): string {
  const { lamps, ...inputs } = template.inputs;
  const { irradiance, ...nodes } = template.nodes;
  return JSON.stringify({
    ...template,
    inputs: useLightmap ? { ...inputs, lightmap: { type: 'raster_ranked' } } : { ...inputs, lamps },
    nodes: {
      ...nodes,
      ...(!useLightmap && { irradiance: {
        ...irradiance, parameters: { ...irradiance.parameters, cutoff_metres: params.lamp_ext },
      } }),
      road_res: distanceResponse(
        'inputs.roads', params.road_buffer, [1, 0.5], params.road_xmax, params.road_resmax, 0, 0, 'infinity',
      ),
      river_res: distanceResponse(
        'inputs.rivers', params.river_buffer, [0, 1], params.river_xmax, params.river_resmax, 0,
        params.river_resmax, 'infinity',
      ),
      landscape_res: {
        ...nodes.landscape_res,
        operations: [
          { op: 'override', inputs: { where: 'inputs.buildings' }, parameters: {
            value: params.landscape_rankmax, interval: '(0,inf)',
          } },
          { op: 'power_response', parameters: {
            input_range: [0, params.landscape_rankmax], base_range: [0, 1],
            exponent: params.landscape_xmax, scale: params.landscape_resmax, offset: 0, above: params.landscape_resmax,
          } },
          nodes.landscape_res.operations[4],
        ],
      },
      unmanaged_hedge_res: vegetationResistance('(3,6)', 1, params),
      tree_res: vegetationResistance('[6,inf)', 2, params),
      managed_hedge_res: vegetationResistance('(1,3)', 4, params),
      lamp_res: {
        input: useLightmap ? 'inputs.lightmap' : 'nodes.irradiance',
        operations: [
          nodes.lamp_res.operations[0],
          { op: 'power_response', parameters: {
            input_range: [0, 1], base_range: [0, 1],
            exponent: params.lamp_xmax, scale: params.lamp_resmax, offset: 0,
          } },
          nodes.lamp_res.operations[2],
        ],
      },
    },
  });
}

export async function runPipelineBrowser(
  roads: Float32Array,
  rivers: Float32Array,
  buildings: Float32Array,
  dtm: Float32Array,
  dsm: Float32Array,
  generic: Float32Array,
  lamps: Float32Array,
  landcover: Float32Array,
  params: ResistanceParams,
  lightmap?: Float32Array,
): Promise<ResistanceResult> {
  try {
    const result = await runResistancePipelineBrowserAsync(
      resistanceModel(params, lightmap !== undefined),
      { roads, rivers, buildings, dtm, dsm, generic, landcover, ...(lightmap ? { lightmap } : { lamps }) },
      { nrows: params.nrows, ncols: params.ncols, cellsize: params.pixw },
      { allLayers: true },
    );
    return {
      totalRes: result.output,
      lampRes: result.layers.lamp_res.data,
      roadRes: result.layers.road_res.data,
      riverRes: result.layers.river_res.data,
      landscapeRes: result.layers.landscape_res.data,
      linearRes: result.layers.linear_res.data,
      genericRes: generic,
      softSurf: result.layers.surfaces.translucent,
      hardSurf: result.layers.surfaces.opaque,
      nrows: result.nrows,
      ncols: result.ncols,
    };
  } catch (error) {
    throw new Error(`Resistance pipeline error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

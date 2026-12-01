import { solveCurrentAsync } from 'mini-connectivity';

export interface ConnectivitySolveResult {
  voltages: Float32Array;
  current: Float32Array;
  nrows: number;
  ncols: number;
  totalIters: number;
  /** Non-fatal residual warning (solve finished but did not reach `tol`). */
  warning?: string;
}

export async function solveConnectivity(
  resistance: Float32Array,
  nrows: number,
  ncols: number,
  nodata: number,
  source: Float32Array,
  ground: Float32Array,
  maxIter = 100_000,
  tol = 1e-4,
  useDirichletGround = false,
): Promise<ConnectivitySolveResult> {
  // Circuitscape excludes sources and grounds on missing resistance cells.
  // WASM retains those cells as high-resistance nodes for multigrid, so leaving
  // sources there would inject current outside the actual study area.
  const maskedSource = source.slice();
  const maskedGround = ground.slice();
  for (let i = 0; i < resistance.length; i++) {
    if (!Number.isFinite(resistance[i]) || resistance[i] <= 0 || resistance[i] === nodata) {
      maskedSource[i] = 0;
      maskedGround[i] = 0;
    }
  }
  const parsed = await solveCurrentAsync(
    resistance, nrows, ncols, nodata, maskedSource, maskedGround,
    { maxIter, tol, useDirichletGround, precision: 'mixed', lowMemory: true },
  );
  if (!parsed.output?.voltages || !parsed.output.current_map) {
    throw new Error(parsed.error ? `Connectivity solve error: ${parsed.error}` : 'Connectivity solve returned no voltage/current maps.');
  }
  return {
    voltages: Float32Array.from(parsed.output.voltages),
    current: Float32Array.from(parsed.output.current_map),
    nrows: parsed.output.nrows ?? nrows,
    ncols: parsed.output.ncols ?? ncols,
    totalIters: parsed.total_iters ?? 0,
    ...(parsed.error ? { warning: parsed.error } : {}),
  };
}

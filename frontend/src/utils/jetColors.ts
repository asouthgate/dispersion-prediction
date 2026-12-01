const N_CLASSES = 500;
const JET_RED = [[0, 0], [0.35, 0], [0.66, 1], [0.89, 1], [1, 0.5]];
const JET_GREEN = [[0, 0], [0.125, 0], [0.375, 1], [0.64, 1], [0.91, 0], [1, 0]];
const JET_BLUE = [[0, 0.5], [0.11, 1], [0.34, 1], [0.65, 0], [1, 0]];

function jetChannel(t: number, stops: number[][]) {
  let i = 0;
  while (i < stops.length - 2 && t > stops[i + 1][0]) i++;
  const [t0, v0] = stops[i], [t1, v1] = stops[i + 1];
  return Math.floor(255 * Math.max(0, Math.min(1, v0 + (v1 - v0) * (t - t0) / (t1 - t0))));
}
export const JET_COLORS = Array.from({ length: N_CLASSES }, (_, i) => {
  const t = i / (N_CLASSES - 1);
  return [JET_RED, JET_GREEN, JET_BLUE].map(stops => jetChannel(t, stops));
});

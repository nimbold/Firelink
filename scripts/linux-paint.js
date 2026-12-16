import { execFileSync } from 'node:child_process';

// Only capture the dedicated Xvfb display created by smoke-linux-rendering.sh.
// The Wayland compositor is nested on the same display. Inspect the final
// pixels in memory, never expose a screenshot in logs or build artifacts.
export function hasWindowContent(gray, width, height) {
  if (gray.length !== width * height) return false;
  const regions = new Set();
  for (let y = 2; y < height - 2; y++) {
    let strokes = 0;
    for (let x = 2; x < width - 2; x++) {
      const i = y * width + x;
      // Text and icons have short, contrasting strokes. A blank window,
      // frame, shadow or horizontal color boundary doesn't.
      if ((gray[i] - gray[i - 2]) * (gray[i] - gray[i + 2]) > 32 * 32) strokes++;
    }
    if (strokes >= 8) regions.add(Math.floor(y * 8 / height));
  }
  return regions.size >= 3;
}

export function assertLinuxPaint() {
  const pixels = execFileSync('import', [
    '-window', 'root', '-resize', '960x600!', '-depth', '8', 'gray:-',
  ], { timeout: 5000, maxBuffer: 1024 * 1024 });
  if (!hasWindowContent(pixels, 960, 600)) {
    throw new Error('Firelink reported readiness but the isolated display has no visible application content.');
  }
}

/// <reference lib="dom" />
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, devices, type Browser, type Locator, type Page } from '@playwright/test';

/** Phone form factor for every clip (iPhone 13: 390x844, DPR 3, touch). */
const PHONE = devices['iPhone 13'];
export const VIEWPORT = PHONE.viewport;
export const OUT_DIR = path.resolve(__dirname, '../../demo-videos');
const RAW_DIR = path.join(OUT_DIR, '.raw');

/**
 * Overlay: a caption pill near the bottom and a cursor dot (Playwright videos show no pointer).
 * The pill sits above the sticky action footer (e.g. the submit wizard's Back/Next bar) so it
 * covers neither page titles nor primary buttons.
 */
const OVERLAY_SCRIPT = `
(() => {
  // Top frame only: embedded frames (e.g. the PDF viewer) must not draw a second caption.
  if (window !== window.top) return;
  const KEY = '__demo_caption';
  const ensure = () => {
    if (document.getElementById('__demo_caption')) return;
    const cap = document.createElement('div');
    cap.id = '__demo_caption';
    cap.setAttribute('aria-hidden', 'true');
    cap.style.cssText = 'position:fixed;bottom:88px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
      'max-width:92%;padding:8px 14px;border-radius:16px;background:rgba(20,24,26,0.92);color:#fff;' +
      'font:600 14px system-ui,sans-serif;pointer-events:none;text-align:center;box-shadow:0 4px 14px rgba(0,0,0,.35)';
    const dot = document.createElement('div');
    dot.id = '__demo_cursor';
    dot.setAttribute('aria-hidden', 'true');
    dot.style.cssText = 'position:fixed;top:0;left:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;' +
      'background:rgba(255,80,60,.75);border:2px solid #fff;z-index:2147483647;pointer-events:none;display:none';
    document.documentElement.append(cap, dot);
    const t = sessionStorage.getItem(KEY) || '';
    cap.textContent = t;
    cap.style.display = t ? 'block' : 'none';
    window.addEventListener('mousemove', (e) => {
      dot.style.display = 'block';
      dot.style.left = e.clientX + 'px';
      dot.style.top = e.clientY + 'px';
    }, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensure);
  else ensure();
})();
`;

/** Show a step caption on screen (persisted across full page loads). */
export async function caption(page: Page, text: string): Promise<void> {
  await page.evaluate((t) => {
    sessionStorage.setItem('__demo_caption', t);
    const el = document.getElementById('__demo_caption');
    if (el) {
      el.textContent = t;
      el.style.display = t ? 'block' : 'none';
    }
  }, text);
}

export const pause = (page: Page, ms = 1800) => page.waitForTimeout(ms);

/** Caption, then hold so a viewer can read it and take in the screen. */
export async function step(page: Page, text: string, hold = 2500): Promise<void> {
  await caption(page, text);
  await pause(page, hold);
}

async function glide(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 18 });
}

export async function click(page: Page, target: Locator): Promise<void> {
  await glide(page, target);
  await page.waitForTimeout(450);
  await target.click();
  await page.waitForTimeout(700);
}

/** Visible typing at human speed; replaces any prefilled value. */
export async function type(page: Page, target: Locator, text: string, delay = 55): Promise<void> {
  await glide(page, target);
  await target.click();
  // Date inputs take keystrokes per locale segment (mm/dd/yyyy), so set ISO values directly.
  if ((await target.getAttribute('type')) === 'date') {
    await target.fill(text);
  } else {
    await target.fill('');
    await target.pressSequentially(text, { delay });
  }
  await page.waitForTimeout(350);
}

export async function choose(page: Page, target: Locator, label: string): Promise<void> {
  await glide(page, target);
  await page.waitForTimeout(400);
  await target.selectOption({ label });
  await page.waitForTimeout(700);
}

/**
 * New-headless Chromium (launchPdfBrowser) on macOS captures video frames from the window minus an 88px
 * title/tool-bar inset, so a viewport-sized window loses its bottom 88px (padded grey).
 * Grow the window by that inset so frames cover the whole viewport. Override with
 * DEMO_WINDOW_INSET (0 on other platforms by default).
 */
async function fitWindow(page: Page): Promise<void> {
  const inset = Number(process.env.DEMO_WINDOW_INSET ?? (process.platform === 'darwin' ? 88 : 0));
  if (!inset) return;
  const cdp = await page.context().newCDPSession(page);
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', {
    windowId,
    bounds: { width: VIEWPORT.width, height: VIEWPORT.height + inset },
  });
  await cdp.detach();
}
const pdfBrowsers = new WeakSet<Browser>();
/**
 * A full Chromium (new-headless mode) for clips that open a PDF in the in-app viewer:
 * the default headless shell has no PDF viewer and would record a blank frame. Only
 * those clips use it; it has shown intermittent multi-minute stalls on macOS, so the
 * other clips stay on the headless shell.
 */
/**
 * On macOS, full Chromium stops producing frames (and the clip stalls for minutes)
 * once the display sleeps. Hold a display-sleep assertion for the life of this process.
 */
function keepDisplayAwake(): void {
  if (process.platform !== 'darwin') return;
  spawn('caffeinate', ['-d', '-w', String(process.pid)], { stdio: 'ignore' }).unref();
}
export async function launchPdfBrowser(): Promise<Browser> {
  keepDisplayAwake();
  const b = await chromium.launch({ channel: 'chromium' });
  pdfBrowsers.add(b);
  return b;
}
/**
 * Record one continuous clip: a fresh context (own session) with video on, run
 * `fn`, close, and return the saved raw WebM path.
 */
export async function record(
  browser: Browser,
  name: string,
  fn: (page: Page) => Promise<void>
): Promise<string> {
  mkdirSync(RAW_DIR, { recursive: true });
  const context = await browser.newContext({
    ...PHONE,
    recordVideo: { dir: RAW_DIR, size: VIEWPORT },
  });
  await context.addInitScript(OVERLAY_SCRIPT);
  const page = await context.newPage();
  if (pdfBrowsers.has(browser)) {
    await fitWindow(page);
  }
  const video = page.video();
  try {
    await fn(page);
  } catch (err) {
    await page
      .screenshot({ path: path.join(RAW_DIR, `${name}-failure.png`) })
      .catch(() => undefined);
    throw err;
  } finally {
    await context.close();
  }
  const file = path.join(RAW_DIR, `${name}.webm`);
  await video!.saveAs(file);
  return file;
}

type Encoder = (args: string[]) => { status: number | null; stderr: string };
/**
 * Find an H.264-capable ffmpeg: FFMPEG=/path, then ffmpeg on PATH, then the
 * linuxserver/ffmpeg Docker image (Playwright's bundled ffmpeg only does VP8).
 * Docker mounts the output dir at the same path so file paths work unchanged.
 */
function findEncoder(): Encoder | null {
  const run = (bin: string, args: string[]) => {
    const r = spawnSync(bin, args, { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr };
  };
  const bin = process.env.FFMPEG ?? 'ffmpeg';
  if (spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0) {
    return (args) => run(bin, args);
  }
  const image = process.env.FFMPEG_DOCKER_IMAGE ?? 'linuxserver/ffmpeg';
  if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status === 0) {
    return (args) =>
      run('docker', [
        ...['run', '--rm', '-v', `${OUT_DIR}:${OUT_DIR}`, '--entrypoint', 'ffmpeg', image],
        ...args,
      ]);
  }
  return null;
}
/**
 * Publish clips as demo-videos/<name>.mp4 (H.264), joining multiple clips in
 * order. Without an H.264 ffmpeg, a single clip is copied as <name>.webm;
 * multiple clips are copied as <name>-1.webm, <name>-2.webm, ... because WebM
 * files cannot be joined without it.
 */
export function publish(role: string, clips: string[]): string[] {
  const ff = findEncoder();
  if (!ff) {
    if (clips.length === 1) {
      const out = path.join(OUT_DIR, `${role}.webm`);
      copyFileSync(clips[0], out);
      return [out];
    }
    return clips.map((c, i) => {
      const out = path.join(OUT_DIR, `${role}-${i + 1}.webm`);
      copyFileSync(c, out);
      return out;
    });
  }
  const out = path.join(OUT_DIR, `${role}.mp4`);
  const listFile = path.join(RAW_DIR, `${role}.txt`);
  writeFileSync(listFile, clips.map((c) => `file '${c}'`).join('\n'));
  const r = ff([
    ...['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile],
    ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-r', '25'],
    ...['-movflags', '+faststart', out],
  ]);
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${role}: ${r.stderr}`);
  return [out];
}
export function cleanOutputs(): void {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
}

/// <reference lib="dom" />
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Browser, Locator, Page } from '@playwright/test';

export const VIEWPORT = { width: 1280, height: 800 };
export const OUT_DIR = path.resolve(__dirname, '../../demo-videos');
const RAW_DIR = path.join(OUT_DIR, '.raw');

/** Overlay: a caption pill at the top and a cursor dot (Playwright videos show no pointer). */
const OVERLAY_SCRIPT = `
(() => {
  const KEY = '__demo_caption';
  const ensure = () => {
    if (document.getElementById('__demo_caption')) return;
    const cap = document.createElement('div');
    cap.id = '__demo_caption';
    cap.setAttribute('aria-hidden', 'true');
    cap.style.cssText = 'position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:2147483647;' +
      'max-width:70%;padding:10px 22px;border-radius:999px;background:rgba(20,24,26,0.92);color:#fff;' +
      'font:600 18px system-ui,sans-serif;pointer-events:none;text-align:center;box-shadow:0 4px 14px rgba(0,0,0,.35)';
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

/** Visible typing at human speed. */
export async function type(page: Page, target: Locator, text: string): Promise<void> {
  await glide(page, target);
  await target.click();
  await target.pressSequentially(text, { delay: 55 });
  await page.waitForTimeout(350);
}

export async function choose(page: Page, target: Locator, label: string): Promise<void> {
  await glide(page, target);
  await page.waitForTimeout(400);
  await target.selectOption({ label });
  await page.waitForTimeout(700);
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
    viewport: VIEWPORT,
    recordVideo: { dir: RAW_DIR, size: VIEWPORT },
  });
  await context.addInitScript(OVERLAY_SCRIPT);
  const page = await context.newPage();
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

function ffmpegBin(): string | null {
  const bin = process.env.FFMPEG ?? 'ffmpeg';
  const r = spawnSync(bin, ['-version'], { stdio: 'ignore' });
  return r.status === 0 ? bin : null;
}

/**
 * Publish clips as demo-videos/<role>.mp4 (H.264) when ffmpeg is available
 * (PATH or FFMPEG=/path/to/ffmpeg), joining multiple clips in order. Without
 * ffmpeg, a single clip is copied as <role>.webm; multiple clips are copied as
 * <role>-1.webm, <role>-2.webm, ... because WebM files cannot be joined without it.
 */
export function publish(role: string, clips: string[]): string[] {
  const ff = ffmpegBin();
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
  const r = spawnSync(
    ff,
    [
      ...['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile],
      ...['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-r', '25'],
      ...['-movflags', '+faststart', out],
    ],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${role}: ${r.stderr}`);
  return [out];
}

export function cleanOutputs(): void {
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(RAW_DIR, { recursive: true });
}

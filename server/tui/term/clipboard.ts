/**
 * Terminal clipboard helpers: image paste (Windows/macOS/Wayland/X11) and
 * text copy (OSC 52 + local platform fallback).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { KeypressInfo } from "./input-filter";
import { clipboardSequence } from "./theme";
export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export interface ClipboardImage {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly name: string;
}

const WINDOWS_READ_PNG = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$clipboard = [Windows.Forms.Clipboard]::GetDataObject()
if ($null -eq $clipboard) { exit }
$png = $clipboard.GetData('PNG', $false)
if ($png -is [IO.MemoryStream]) { $png = $png.ToArray() }
if ($png -isnot [byte[]]) {
  $bitmap = $clipboard.GetData([Windows.Forms.DataFormats]::Bitmap)
  if ($bitmap -isnot [Drawing.Image]) { exit }
  $stream = [IO.MemoryStream]::new()
  try {
    $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    $png = $stream.ToArray()
  } finally {
    $stream.Dispose()
    $bitmap.Dispose()
  }
}
[Console]::OpenStandardOutput().Write($png, 0, $png.Length)
`;

const MACOS_READ_PNG = `
ObjC.import('AppKit');
function run() {
  const pasteboard = $.NSPasteboard.generalPasteboard;
  let png = pasteboard.dataForType('public.png');
  if (!png || !png.length) {
    const tiff = pasteboard.dataForType('public.tiff');
    if (!tiff || !tiff.length) return;
    const bitmap = $.NSBitmapImageRep.imageRepWithData(tiff);
    if (!bitmap || bitmap.isNil()) return;
    png = bitmap.representationUsingTypeProperties(4, $({}));
  }
  if (png && png.length) $.NSFileHandle.fileHandleWithStandardOutput.writeData(png);
}
`;

export function isImagePasteKey(key: KeypressInfo): boolean {
  return key.name === "v" && (key.ctrl || key.meta) === true;
}

export async function readClipboardImage(): Promise<ClipboardImage | null> {
  if (process.platform === "win32") {
    const powershell = join(
      process.env["SystemRoot"] ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const png = await readCommand([powershell, "-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_READ_PNG]);
    return wrapImage(png, "image/png");
  }
  if (process.platform === "darwin") {
    const png = await readCommand(["/usr/bin/osascript", "-l", "JavaScript", "-e", MACOS_READ_PNG]);
    return wrapImage(png, "image/png");
  }
  const wayland = process.env["WAYLAND_DISPLAY"] && Bun.which("wl-paste");
  const x11 = process.env["DISPLAY"] && Bun.which("xclip");
  if (!wayland && !x11) throw new Error("Image paste needs a local clipboard (wl-paste or xclip on Linux).");
  for (const mimeType of IMAGE_MIME_TYPES) {
    const args = wayland ? [wayland, "--type", mimeType] : [x11!, "-selection", "clipboard", "-t", mimeType, "-o"];
    const bytes = await readCommand(args, { noMatch: true });
    if (bytes.length) return wrapImage(bytes, mimeType);
  }
  return null;
}

function wrapImage(bytes: Buffer, mimeType: string): ClipboardImage | null {
  if (!bytes.length) return null;
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
  return { bytes: new Uint8Array(bytes), mimeType, name: `paste-${Date.now()}.${ext}` };
}

async function readCommand(args: string[], options?: { readonly noMatch: boolean }): Promise<Buffer> {
  const child = Bun.spawn(args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
    timeout: 5_000,
  });
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CLIPBOARD_IMAGE_BYTES) throw new Error("Clipboard image exceeds 10 MB.");
      chunks.push(value);
    }
    const code = await child.exited;
    if (code === 0) return Buffer.concat(chunks, size);
    if (options?.noMatch && code === 1 && size === 0) return Buffer.alloc(0);
    throw new Error("Could not read an image from the clipboard.");
  } finally {
    if (child.exitCode === null) child.kill();
    reader.releaseLock();
  }
}

/** Write text to clipboard via OSC 52 and (when local) the OS clipboard tool. */
export function copyTextToClipboard(text: string, writeOut: (seq: string) => void): void {
  writeOut(clipboardSequence(text));
  if (process.env["SSH_CONNECTION"] || process.env["SSH_TTY"]) return;
  if (process.platform === "win32" && process.env["WT_SESSION"]) return;
  const command =
    process.platform === "darwin"
      ? ["pbcopy"]
      : process.platform === "win32"
        ? [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Set-Clipboard -Value ([Console]::In.ReadToEnd())",
          ]
        : process.env["WAYLAND_DISPLAY"]
          ? ["wl-copy"]
          : ["xclip", "-selection", "clipboard"];
  try {
    const child = Bun.spawn({ cmd: command, stdin: "pipe", stdout: "ignore", stderr: "ignore", windowsHide: true });
    child.stdin.write(text);
    void child.stdin.end();
  } catch {
    // OSC 52 was already emitted.
  }
}

/** Open a URL in the system browser (best-effort; skipped over SSH). */
export function openUrlInBrowser(url: string): boolean {
  if (process.env["SSH_CONNECTION"] || process.env["SSH_TTY"]) return false;
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    const child = Bun.spawn({ cmd, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Materialize bytes to a safe temp path and launch the OS default viewer (Photos / Preview / xdg-open). */
export function openBytesInNativeViewer(
  bytes: Uint8Array,
  name: string,
  sha256: string,
): { readonly ok: boolean; readonly filePath: string } {
  const dir = join(tmpdir(), "meshrooms-tui-files");
  mkdirSync(dir, { recursive: true });
  const safeName = basename(name).replace(/[^A-Za-z0-9._-]+/g, "_") || "file";
  const filePath = join(dir, `${sha256.slice(0, 12)}-${safeName}`);
  writeFileSync(filePath, bytes);
  const ok = openUrlInBrowser(filePath);
  return { ok, filePath };
}

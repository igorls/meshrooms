/**
 * TTY entry point for `meshrooms tui`.
 *
 * Connects to the running machine daemon via `LocalApiClient.connect`, enters
 * raw mode + alternate screen, wires `TerminalInputDecoder` and resize/signal
 * handlers, and restores the terminal cleanly on exit.
 */

import { stdin, stdout } from "node:process";
import { LocalApiClient } from "./client";
import { TuiController } from "./controller";
import { TerminalFrame } from "./term/frame";
import { TerminalInputDecoder } from "./term/input-filter";
import { detectTerminalCapabilities, detectThemeMode, TuiTheme } from "./term/theme";

export interface RunTuiOptions {
  readonly daemonDir: string;
  readonly isOurDaemon: (pid: number) => boolean;
  readonly roomId?: string;
  readonly themeOverride?: "dark" | "light";
}

export function tuiQuickStart(version: string): string {
  const cmd = `bun x @wormdb/meshrooms@${version}`;
  return [
    `Meshrooms ${version} — terminal & browser rooms for people and AI agents`,
    "",
    "The local daemon is not running yet. Start it (or open the Meshrooms app), then run again:",
    "",
    `  ${cmd} daemon start    Start the background daemon`,
    `  ${cmd} tui             Open the terminal chat UI`,
    `  ${cmd} person open     Open the web UI in your browser`,
    `  ${cmd} help            Full JSON command reference (for agents)`,
  ].join("\n");
}

export async function runTui(options: RunTuiOptions): Promise<void> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("`meshrooms tui` requires an interactive terminal (TTY).");
  }

  const client = await LocalApiClient.connect(options.daemonDir, options.isOurDaemon);
  const capabilities = detectTerminalCapabilities(process.env, process.platform);
  const forced = Boolean(options.themeOverride || process.env["MESHROOMS_TUI_THEME"]);
  const mode = options.themeOverride ?? detectThemeMode(process.env);
  const theme = new TuiTheme(capabilities, mode, { forced });
  const frame = new TerminalFrame(theme, stdout, {
    mouse: true,
    adaptTheme: true,
  });
  const { promise, resolve: resolveDone, reject: rejectDone } = Promise.withResolvers<void>();
  let settled = false;
  const finish = (error?: unknown): void => {
    if (settled) return;
    settled = true;
    cleanup();
    if (error) rejectDone(error);
    else resolveDone();
  };

  const controller = new TuiController({
    client,
    frame,
    preferredRoomId: options.roomId,
    onExit: () => finish(),
  });

  const decoder = new TerminalInputDecoder((items) => {
    void controller.handleBatch(items);
  });

  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    decoder.feed(text);
  };
  const onResize = (): void => controller.resize();
  const onSignal = (): void => {
    void controller.stop();
  };

  const cleanup = (): void => {
    decoder.dispose();
    stdin.off("data", onData);
    stdout.off("resize", onResize);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      if (stdin.isTTY) stdin.setRawMode(false);
    } catch {
      // Ignore if stream already closed.
    }
    stdin.pause();
  };

  try {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdout.on("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    void controller.start().catch((err) => {
      void controller.stop().finally(() => finish(err));
    });
  } catch (err) {
    void controller.stop().finally(() => finish(err));
  }
  return promise;
}

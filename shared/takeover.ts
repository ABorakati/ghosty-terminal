import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Wire contract for the opt-in takeover of Paseo's own Terminal button (`takeoverPaseoTerminal`).
 * A terminal request from the Paseo app reaches the plugin's `terminal.create.before` hook on the
 * daemon. The hook cannot cancel it, so the launch is redirected: a small wrapper process connects
 * to a private local endpoint, the plugin publishes the launch to the clients that have the
 * workspace on screen, and one of them opens a Ghostty tab that claims it.
 */

/** Set to `1` in a terminal request's environment to keep that terminal Paseo's own. */
export const TAKEOVER_BYPASS_ENV = "PASEO_GHOSTTY_BYPASS";

/** The error every claim that lost gets. The panel closes its tab quietly on it. */
export const LAUNCH_LOST = "This terminal was already opened or has expired.";

/** What a client needs to open a tab. The command, arguments and environment stay on the daemon. */
export const TakeoverLaunchSchema = z.object({
  launchId: z.string().min(1),
  workspaceId: z.string().min(1),
  cwd: z.string(),
  name: z.string().nullable(),
  /**
   * The Paseo terminal that this launch replaces, when the daemon could tell which one it is.
   * The client closes that tab if Paseo leaves it open after the wrapper exits.
   */
  nativeTerminalId: z.string().nullable(),
});

export type TakeoverLaunch = z.infer<typeof TakeoverLaunchSchema>;

/**
 * Launches for one workspace. A client subscribes while that workspace is on screen: the daemon
 * only publishes to subscribers, and only wraps a terminal when somebody is subscribed.
 */
export const takeoverLaunches = defineSubscription({
  name: "ghostty.takeover.launches",
  input: z.object({ workspaceId: z.string().min(1) }),
  event: TakeoverLaunchSchema,
});

/**
 * Starts the Ghostty session for a published launch. The first claim wins and creates the session
 * under `sessionId`. Every later claim returns `ok: false` and the losing tab closes itself.
 */
export const takeoverClaim = defineRpc({
  name: "ghostty.takeover.claim",
  input: z.object({
    launchId: z.string().min(1),
    sessionId: z.string().min(1),
  }),
  output: z.object({
    ok: z.boolean(),
    error: z.string().optional(),
  }),
});

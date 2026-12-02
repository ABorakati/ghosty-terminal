import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { SessionSummary } from "../shared/terminal";
import type { SessionManager } from "./sessions";

function describeSession(session: SessionSummary): string {
  const label = session.displayTitle || session.title || session.name || "Ghostty Terminal";
  const state = session.busy ? "running a command" : session.running ? "idle" : "exited";
  return `${session.id}  ${label}  [${state}]  ${session.shellId}  ${session.cols}x${session.rows}  ${session.cwd}`;
}
function notFound(sessionId: string) {
  return { text: `No Ghostty terminal with sessionId "${sessionId}".`, isError: true };
}

/** MCP tools that let an agent drive Ghostty terminals hosted by this plugin. */
export function createGhosttyAgentTools(sessions: SessionManager): AgentToolDefinition[] {
  const listTerminals = defineAgentTool({
    name: "ghostty_list_terminals",
    title: "List Ghostty terminals",
    description:
      "List active Ghostty terminals. Defaults to the current workspace (or working directory); set all=true for every workspace.",
    input: z.object({
      all: z.boolean().optional().describe("List terminals from every workspace."),
      workspaceId: z.string().optional().describe("Only list terminals in this workspace."),
    }),
    execute(input, { agent }) {
      let list: SessionSummary[];
      if (input.all) {
        list = sessions.listSessions();
      } else if (input.workspaceId) {
        list = sessions.listSessions({ workspaceId: input.workspaceId });
      } else if (agent.workspaceId) {
        list = sessions.listSessions({ workspaceId: agent.workspaceId });
      } else {
        list = sessions.listSessions({ cwd: agent.cwd });
      }
      const text = list.length === 0 ? "No active Ghostty terminals." : list.map(describeSession).join("\n");
      return { text, structuredContent: { sessions: list } };
    },
  });

  const createTerminal = defineAgentTool({
    name: "ghostty_create_terminal",
    title: "Create Ghostty terminal",
    description:
      "Start a new Ghostty terminal in the current workspace. Optionally run a command or type initial input.",
    input: z.object({
      cwd: z.string().optional().describe("Working directory. Defaults to the agent's working directory."),
      name: z.string().optional().describe("Display name for the terminal."),
      command: z.string().optional().describe("Program to run instead of the default shell."),
      args: z.array(z.string()).optional().describe("Arguments for `command`."),
      initialInput: z.string().optional().describe("Text written to the terminal right after it starts."),
      cols: z.number().int().min(20).max(500).optional(),
      rows: z.number().int().min(5).max(200).optional(),
    }),
    async execute(input, { agent }) {
      try {
        const session = await sessions.createSession({
          workspaceId: agent.workspaceId ?? undefined,
          cwd: input.cwd ?? agent.cwd,
          name: input.name,
          agentId: agent.id,
          agentTitle: agent.title ?? undefined,
          command: input.command,
          args: input.args,
          initialInput: input.initialInput,
          cols: input.cols,
          rows: input.rows,
        });
        return {
          text: `Created Ghostty terminal.\nsessionId: ${session.id}\ncwd: ${session.cwd}\nshellId: ${session.shellId}`,
          structuredContent: { session },
        };
      } catch (error) {
        return {
          text: `Failed to create Ghostty terminal: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  });

  const sendKeys = defineAgentTool({
    name: "ghostty_send_keys",
    title: "Send keys to Ghostty terminal",
    description:
      "Send keystrokes to a Ghostty terminal. Key tokens such as <Enter>, <C-c>, <Tab>, <Esc> and arrows are expanded unless literal=true.",
    input: z.object({
      sessionId: z.string().min(1),
      keys: z.string().describe("Text and key tokens to send, e.g. `ls -la<Enter>`."),
      literal: z.boolean().optional().describe("Send `keys` verbatim without expanding key tokens."),
    }),
    execute(input) {
      if (!sessions.sendKeys(input.sessionId, input.keys, input.literal)) return notFound(input.sessionId);
      return { text: `Sent keys to ${input.sessionId}.` };
    },
  });

  const captureTerminal = defineAgentTool({
    name: "ghostty_capture_terminal",
    title: "Capture Ghostty terminal output",
    description: "Read the most recent output lines of a Ghostty terminal.",
    input: z.object({
      sessionId: z.string().min(1),
      lines: z.number().int().min(1).max(2000).optional().describe("Lines to capture. Default 120."),
      stripAnsi: z.boolean().optional().describe("Remove ANSI escape sequences. Default true."),
    }),
    execute(input) {
      const result = sessions.capture(input.sessionId, {
        lines: input.lines ?? 120,
        stripAnsi: input.stripAnsi ?? true,
      });
      if (!result.ok) return notFound(input.sessionId);
      return {
        text: result.text.length > 0 ? result.text : "(terminal output is empty)",
        structuredContent: { totalLines: result.totalLines },
      };
    },
  });

  const killTerminal = defineAgentTool({
    name: "ghostty_kill_terminal",
    title: "Kill Ghostty terminal",
    description: "Kill a Ghostty terminal's shell and forget the session.",
    input: z.object({ sessionId: z.string().min(1) }),
    execute(input) {
      if (!sessions.kill(input.sessionId)) return notFound(input.sessionId);
      return { text: `Killed Ghostty terminal ${input.sessionId}.` };
    },
  });

  return [listTerminals, createTerminal, sendKeys, captureTerminal, killTerminal];
}

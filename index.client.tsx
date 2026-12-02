import type { PluginClientContribution } from "@getpaseo/plugin/client";
import { GhosttyPanel } from "./client/ghostty-panel";
import { GHOSTTY_ICON } from "./client/icon";
import { registerIntegrations } from "./client/integrations";
import { registerLauncher } from "./client/launcher";
import { TerminalSettings } from "./client/settings-screen";

const contribute: PluginClientContribution = (client) => {
  const removePanel = client.addWorkspacePanel({
    id: "terminal",
    title: "Ghostty",
    icon: GHOSTTY_ICON,
    locations: ["workspace", "explorer"],
    Component: GhosttyPanel,
  });
  const removeSettings = client.addSettingsScreen({
    id: "terminal",
    title: "Terminal",
    icon: GHOSTTY_ICON,
    Component: TerminalSettings,
  });
  const removeLauncher = registerLauncher(client);
  const removeIntegrations = registerIntegrations(client);
  return () => {
    removeIntegrations();
    removeLauncher();
    removeSettings();
    removePanel();
  };
};

export default contribute;

// OpenCode's TUI gives its plugins these two modules (its own bundled copies); peerlink does not install
// them, and the build keeps them as bare imports (tsup.config.ts). opencode-tui.ts types the few parts it uses.
declare module "@opentui/solid";
declare module "solid-js";

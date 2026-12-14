# Linux / WSL

Use headless/offscreen if equivalent. For actual native UI use qualified [agent-desktop](background-backend.md) AT-SPI refs as the default. Existing dogtail/pyatspi Action or EditableText semantic adapters are approval-gated alternatives, not automatic fallbacks, even if qualified. Mandatory native verification does not authorize foreground or another GUI method. X11 scoped window capture or existing isolated Xvfb may be appropriate; qualify actual capture. XTEST, xdotool, pyautogui, ydotool, wtype, libei and portal RemoteDesktop require explicit real-input approval even on virtual displays.

Wayland: use only authorized scoped compositor capture; do not assume X11 capture works or prompt for portal consent. WSLg uses Linux route, not Windows-native proof. Missing display/session or black capture is an environment issue until app failure is established. Virtual display is not physical input proof.

[Hard timeout](hard-timeout.md): require delegated cgroup containment and independent deadline; WSL availability is not inferred from Linux support.

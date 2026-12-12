# Windows

Use qualified [agent-desktop](background-backend.md) UIA refs first. Other GUI automation methods require separate explicit current-interaction approval even if qualified; never fall back automatically, including when native verification is mandatory. Approval-gated alternatives: [Microsoft winapp CLI UI Automation](https://learn.microsoft.com/en-us/windows/apps/dev-tools/winapp-cli/ui-automation) inspect/search/get-value/invoke/set-value, or existing COM UIA/pywinauto UIA Invoke/Value/Window patterns. Capture a verified HWND with Windows Graphics Capture only if non-activating. Do not use winapp screenshot's foreground fallback.

A UIA provider can block on modal; use bounded independent observation. SendInput, click_input, send_keys, focus, restore and global activation require separate explicit owner approval, including probes. No default raw input. Some providers activate windows; qualify actual effects first. Locked desktop, disconnected RDP, Session 0 or secure desktop may prevent UIA/capture; do not bypass UIPI, secure desktop or lock.

[Hard timeout](hard-timeout.md): require job containment before execution and independent deadline.

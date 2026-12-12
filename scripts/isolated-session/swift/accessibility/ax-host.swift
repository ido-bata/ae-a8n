// Minimal AX-probe host: one window, one button. Each AXPress on the
// button increments a counter printed to stdout as `PRESS <n>` — the
// delivery oracle for input-independence measurements (#509, ADR-0010).
//
//   swiftc -O ax-host.swift -o ax-host -framework Cocoa
//   ./ax-host
import Cocoa

final class Probe: NSObject {
    var count = 0
    @objc func pressed(_ sender: Any?) {
        count += 1
        print("PRESS \(count)")
        fflush(stdout)
    }
}

let app = NSApplication.shared
let probe = Probe()
let window = NSWindow(
    contentRect: NSRect(x: 200, y: 200, width: 320, height: 160),
    styleMask: [.titled, .closable, .miniaturizable],
    backing: .buffered, defer: false)
window.title = "AXProbe"
let button = NSButton(title: "AXProbeButton", target: probe, action: #selector(Probe.pressed(_:)))
button.bezelStyle = .rounded
button.frame = NSRect(x: 60, y: 50, width: 200, height: 32)
button.setButtonType(.momentaryPushIn)
window.contentView?.addSubview(button)
window.center()
window.orderFrontRegardless()
// Deliberately no activate(): the probe must stay a *background* app so
// the measurement shows AXPress works without focus theft.
app.run()

import CoreGraphics
import Foundation
import AppKit

// usage: swift drive.swift <pid> <winX> <winY> <winW> <winH> <mode>
// modes: tapclick | pidclick | axpress | sample <seconds>
let args = CommandLine.arguments
let pid = pid_t(args[1])!
let wx = Double(args[2])!, wy = Double(args[3])!, ww = Double(args[4])!, wh = Double(args[5])!
let mode = args[6]
let cx = wx + ww/2, cy = wy + wh/2

func frontmost() -> String {
    let ws = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.WindowServer").first?.processIdentifier ?? 0
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as! [[String:Any]]
    for w in list {
        guard let p = w[kCGWindowOwnerPID as String] as? pid_t, p != getpid(), p != ws else { continue }
        if let layer = w[kCGWindowLayer as String] as? Int, layer != 0 { continue }
        return NSRunningApplication(processIdentifier: p)?.localizedName ?? "pid\(p)"
    }
    return "?"
}
func cursor() -> CGPoint {
    CGEvent(source: nil)?.location ?? .zero
}
func post(_ e: CGEvent?, _ tap: CGEventTapLocation) {
    e?.post(tap: tap)
}
func mEvent(_ type: CGEventType, _ p: CGPoint) -> CGEvent? {
    CGEvent(mouseEventSource: nil, mouseType: type,
            mouseCursorPosition: p, mouseButton: .left)
}

switch mode {
case "sample":
    let secs = Double(args[7]) ?? 5
    let end = Date().addingTimeInterval(secs)
    while Date() < end {
        print(String(format: "%.3f front=%@ cursor=(%.0f,%.0f)",
              Date().timeIntervalSince1970, frontmost(), cursor().x, cursor().y))
        usleep(50000)
    }
case "tapclick":
    print("before front=\(frontmost()) cursor=\(cursor())")
    let p = CGPoint(x: cx, y: cy)
    post(mEvent(.mouseMoved, p), .cghidEventTap)
    usleep(50000)
    post(mEvent(.leftMouseDown, p), .cghidEventTap)
    usleep(80000)
    // small drag to exercise held-button path
    post(mEvent(.leftMouseDragged, CGPoint(x: cx+30, y: cy)), .cghidEventTap)
    usleep(50000)
    post(mEvent(.leftMouseUp, CGPoint(x: cx+30, y: cy)), .cghidEventTap)
    usleep(300000)
    print("after  front=\(frontmost()) cursor=\(cursor())")
case "pidclick":
    print("before front=\(frontmost()) cursor=\(cursor())")
    let p = CGPoint(x: cx, y: cy)
    for t in [CGEventType.mouseMoved, .leftMouseDown] {
        if let e = mEvent(t, p) { e.postToPid(pid) }
        usleep(50000)
    }
    usleep(80000)
    if let e = mEvent(.leftMouseUp, CGPoint(x: cx+30, y: cy)) { e.postToPid(pid) }
    usleep(300000)
    print("after  front=\(frontmost()) cursor=\(cursor())")
case "pidkey":
    print("before front=\(frontmost()) cursor=\(cursor())")
    let src = CGEventSource(stateID: .hidSystemState)
    if let d = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) { d.postToPid(pid) }
    usleep(50000)
    if let u = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) { u.postToPid(pid) }
    usleep(300000)
    print("after  front=\(frontmost()) cursor=\(cursor())")
default:
    print("unknown mode")
}

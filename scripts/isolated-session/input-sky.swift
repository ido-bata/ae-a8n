// PoC vehicle (#509 / goal G3): posts mouse events through the SkyLight
// channel — `SLEventPostToPid` + `SLEventSetIntegerValueField` +
// `CGEventSetWindowLocation` + `SLPSPostEventRecordTo` focus records —
// the recipe measured working by trycua/cua's cua-driver for background
// delivery to normal (non-modal) application windows, where the public
// `CGEvent.postToPid` channel proved mechanism-absent on AE 2027
// (PR #574).
//
//   swiftc -O input-sky.swift -o input-sky
//   ./input-sky click --pid PID --x N --y N --window WID --origin OX,OY
//   ./input-sky drag  --pid PID --from X,Y --to X,Y --window WID --origin OX,OY \
//       [--steps N] [--step-ms N]
//   ./input-sky prime --pid PID --x N --y N --window WID --origin OX,OY
//
// SAFETY: this helper posts REAL mouse events into a target process's
// event queue. It is a delivery vehicle only — every ae-a8n GUI mutation
// must arrive through the operation/gate chain with census re-verification.
// Running it by hand clicks/drags whatever happens to be at the point.
// It never moves the hardware cursor, never activates or raises the
// target, and never posts to the HID/session tap.
//
// Coordinates: --x/--y/--from/--to are global display points (top-left
// origin). --window is the target's CGWindowID and --origin its frame
// origin in the same space; on macOS 27 the window-location stamp is
// window-local (screen point minus window origin), matching what the
// window server writes on a real click.
//
// Event recipe (per cua-driver platform-macos mouse.rs / skylight.rs):
//   stamped mouseMoved primer -> off-screen (-1,-1) down/up primer ->
//   target down/dragged/up. Every event carries f0 phase, f1 clickState,
//   f3 button, f7 subtype, f40 target pid, f51/f91/f92 window id,
//   f58 gesture id, and the window-local location stamp.
//   --focus additionally posts the SLPSPostEventRecordTo focus record
//   (0x0d, marker 0x01) so the target window becomes AppKit-key without
//   raising — the same no-raise activation cua uses before pixel clicks.
//
// Output is one JSON receipt on stdout; diagnostics on stderr.
// Usage errors exit 2; runtime failures exit 1.
import Cocoa
import CoreGraphics
import Foundation

let USAGE = """
usage:
  input-sky click --pid PID --x N --y N --window WID --origin OX,OY
      [--steps N] [--step-ms N] [--focus] [--route sky|public|both]
  input-sky drag  --pid PID --from X,Y --to X,Y --window WID --origin OX,OY
      [--steps N] [--step-ms N] [--focus] [--route sky|public|both]
  input-sky prime --pid PID --x N --y N --window WID --origin OX,OY [--focus]

--route sky posts through SLEventPostToPid (private SkyLight SPI,
dlopen'd); public falls back to CGEvent.postToPid; both posts each event
twice through both channels (diagnostic only — can double-deliver).
"""

func failUsage(_ message: String) -> Never {
    FileHandle.standardError.write(Data("input-sky: \(message)\n\(USAGE)".utf8))
    exit(2)
}

struct Point {
    let x: Double
    let y: Double
}

struct Parsed {
    var mode = ""
    var pid: pid_t = 0
    var x: Double?
    var y: Double?
    var from: Point?
    var to: Point?
    var windowId: Int64 = 0
    var origin = Point(x: 0, y: 0)
    var steps = 20
    var stepMs = 16
    var focus = false
    var route = "sky"
}

func parsePoint(_ value: String, _ flag: String) -> Point {
    let parts = value.split(separator: ",")
    guard parts.count == 2,
          let x = Double(parts[0]), let y = Double(parts[1]) else {
        failUsage("\(flag) expects X,Y numbers")
    }
    return Point(x: x, y: y)
}

func parse(_ args: [String]) -> Parsed {
    var p = Parsed()
    var i = 0
    while i < args.count {
        let arg = args[i]
        func takeValue() -> String {
            i += 1
            guard i < args.count else { failUsage("\(arg) expects a value") }
            return args[i]
        }
        switch arg {
        case "click", "drag", "prime":
            if p.mode.isEmpty { p.mode = arg } else { failUsage("only one subcommand") }
        case "--pid":
            guard let n = pid_t(takeValue()) else { failUsage("--pid expects an integer") }
            p.pid = n
        case "--x":
            guard let n = Double(takeValue()) else { failUsage("--x expects a number") }
            p.x = n
        case "--y":
            guard let n = Double(takeValue()) else { failUsage("--y expects a number") }
            p.y = n
        case "--from":
            p.from = parsePoint(takeValue(), "--from")
        case "--to":
            p.to = parsePoint(takeValue(), "--to")
        case "--window":
            guard let n = Int64(takeValue()) else { failUsage("--window expects a CGWindowID integer") }
            p.windowId = n
        case "--origin":
            p.origin = parsePoint(takeValue(), "--origin")
        case "--steps":
            guard let n = Int(takeValue()), n > 0 else { failUsage("--steps expects a positive integer") }
            p.steps = n
        case "--step-ms":
            guard let n = Int(takeValue()), n >= 0 else { failUsage("--step-ms expects a non-negative integer") }
            p.stepMs = n
        case "--focus":
            p.focus = true
        case "--route":
            let v = takeValue()
            guard ["sky", "public", "both"].contains(v) else {
                failUsage("--route expects sky, public or both")
            }
            p.route = v
        default:
            if arg.hasPrefix("--") { failUsage("unknown option \(arg)") }
            failUsage("unexpected argument \(arg)")
        }
        i += 1
    }
    return p
}

// MARK: - SkyLight SPI (dlopen, same symbols cua-driver resolves)

typealias SLEventPostToPidFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Void
typealias SLEventSetIntegerValueFieldFn = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void
typealias CGEventSetWindowLocationFn = @convention(c) (UnsafeMutableRawPointer, Double, Double) -> Void
typealias SLPSPostEventRecordToFn = @convention(c) (UnsafeRawPointer, UnsafeRawPointer) -> Int32
typealias CGSMainConnectionIDFn = @convention(c) () -> UInt32
typealias SLSGetWindowOwnerFn = @convention(c) (UInt32, UInt32, UnsafeMutablePointer<UInt32>) -> Int32
typealias SLSGetConnectionPSNFn = @convention(c) (UInt32, UnsafeMutableRawPointer) -> Int32

struct SkyLight {
    var postToPid: SLEventPostToPidFn?
    var setIntField: SLEventSetIntegerValueFieldFn?
    var setWindowLocation: CGEventSetWindowLocationFn?
    var postEventRecordTo: SLPSPostEventRecordToFn?
    var mainConnectionID: CGSMainConnectionIDFn?
    var getWindowOwner: SLSGetWindowOwnerFn?
    var getConnectionPSN: SLSGetConnectionPSNFn?

    init() {
        dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
        dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY | RTLD_GLOBAL)
        // RTLD_DEFAULT is -2 on Darwin; dlsym searches all loaded images.
        let defaultHandle = UnsafeMutableRawPointer(bitPattern: -2)
        func dsym<T>(_ name: String) -> T? {
            guard let p = dlsym(defaultHandle, name) else { return nil }
            return unsafeBitCast(p, to: T.self)
        }
        postToPid = dsym("SLEventPostToPid")
        setIntField = dsym("SLEventSetIntegerValueField")
        setWindowLocation = dsym("CGEventSetWindowLocation")
        postEventRecordTo = dsym("SLPSPostEventRecordTo")
        mainConnectionID = dsym("CGSMainConnectionID")
        getWindowOwner = dsym("SLSGetWindowOwner")
        getConnectionPSN = dsym("SLSGetConnectionPSN")
    }

    var available: Bool { postToPid != nil }
}

let sky = SkyLight()

func eventPtr(_ event: CGEvent) -> UnsafeMutableRawPointer {
    return Unmanaged.passUnretained(event).toOpaque()
}

// MARK: - focus record (SLPSPostEventRecordTo, focus-without-raise)

/// Resolve the PSN that owns `windowId`: CGSMainConnectionID ->
/// SLSGetWindowOwner -> SLSGetConnectionPSN, the modern path cua uses
/// before its GetProcessForPID fallback (which is not exported on
/// macOS 27).
func psnForWindow(_ windowId: Int64) -> [UInt8]? {
    guard let cidFn = sky.mainConnectionID,
          let ownerFn = sky.getWindowOwner,
          let psnFn = sky.getConnectionPSN else { return nil }
    let mainCid = cidFn()
    var ownerCid: UInt32 = 0
    let ownerOk = ownerFn(mainCid, UInt32(truncatingIfNeeded: windowId), &ownerCid) == 0
    guard ownerOk, ownerCid != 0 else { return nil }
    var psn = [UInt8](repeating: 0, count: 8)
    let psnOk = psn.withUnsafeMutableBytes { buf in
        psnFn(ownerCid, buf.baseAddress!)
    }
    return psnOk == 0 ? psn : nil
}

/// Post the 0x0d focus record (marker 0x01) to the target PSN — the
/// focus-without-raise half of cua's prepare_background_pixel_click
/// (defocus of the current front process deliberately omitted).
func postFocusRecord(windowId: Int64) -> Bool {
    guard let post = sky.postEventRecordTo, let psn = psnForWindow(windowId) else { return false }
    var record = [UInt8](repeating: 0, count: 0xF8)
    record[0x04] = 0xF8
    record[0x08] = 0x0D
    let wid = UInt32(truncatingIfNeeded: windowId)
    record[0x3C] = UInt8(wid & 0xFF)
    record[0x3D] = UInt8((wid >> 8) & 0xFF)
    record[0x3E] = UInt8((wid >> 16) & 0xFF)
    record[0x3F] = UInt8((wid >> 24) & 0xFF)
    record[0x8A] = 0x01
    let status = record.withUnsafeBytes { recBuf in
        psn.withUnsafeBytes { psnBuf in
            post(psnBuf.baseAddress!, recBuf.baseAddress!)
        }
    }
    return status == 0
}

// MARK: - event sequence

let source = CGEventSource(stateID: .hidSystemState)

struct Step {
    let type: CGEventType
    let point: Point       // screen point (event location)
    let phase: Int64
    let clickState: Int64
    let subtype: Int64
    let delayMs: UInt64
}

func local(_ point: Point, _ origin: Point) -> Point {
    Point(x: point.x - origin.x, y: point.y - origin.y)
}

func post(_ event: CGEvent, pid: pid_t, windowLocal: Point, route: String) {
    let ptr = eventPtr(event)
    sky.setWindowLocation?(ptr, windowLocal.x, windowLocal.y)
    switch route {
    case "sky":
        if let fn = sky.postToPid {
            fn(pid, ptr)
        } else {
            event.postToPid(pid)
        }
    case "public":
        event.postToPid(pid)
    default: // both
        if let fn = sky.postToPid { fn(pid, ptr) }
        event.postToPid(pid)
    }
}

func run(_ p: Parsed) {
    guard p.pid != 0 else { failUsage("--pid is required") }
    guard p.windowId != 0 else { failUsage("--window is required") }

    var steps: [Step] = []
    let offscreen = Point(x: -1, y: -1)
    switch p.mode {
    case "prime":
        guard let x = p.x, let y = p.y else { failUsage("prime expects --x --y") }
        steps = [Step(type: .mouseMoved, point: Point(x: x, y: y), phase: 2, clickState: 0, subtype: 3, delayMs: 0)]
    case "click":
        guard let x = p.x, let y = p.y else { failUsage("click expects --x --y") }
        let target = Point(x: x, y: y)
        steps = [
            Step(type: .mouseMoved, point: target, phase: 2, clickState: 0, subtype: 3, delayMs: 15),
            Step(type: .leftMouseDown, point: offscreen, phase: 1, clickState: 1, subtype: 3, delayMs: 1),
            Step(type: .leftMouseUp, point: offscreen, phase: 2, clickState: 1, subtype: 3, delayMs: 100),
            Step(type: .leftMouseDown, point: target, phase: 3, clickState: 1, subtype: 3, delayMs: 28),
            Step(type: .leftMouseUp, point: target, phase: 3, clickState: 1, subtype: 3, delayMs: 0),
        ]
    default: // drag
        guard let from = p.from, let to = p.to else { failUsage("drag expects --from X,Y --to X,Y") }
        var plan: [Step] = [
            Step(type: .mouseMoved, point: from, phase: 2, clickState: 0, subtype: 3, delayMs: 15),
            Step(type: .leftMouseDown, point: offscreen, phase: 1, clickState: 1, subtype: 3, delayMs: 1),
            Step(type: .leftMouseUp, point: offscreen, phase: 2, clickState: 1, subtype: 3, delayMs: 100),
            Step(type: .leftMouseDown, point: from, phase: 3, clickState: 1, subtype: 0, delayMs: 30),
        ]
        for i in 1...p.steps {
            let t = Double(i) / Double(p.steps)
            let pt = Point(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
            plan.append(Step(type: .leftMouseDragged, point: pt, phase: 3, clickState: 1, subtype: 0,
                             delayMs: UInt64(i == p.steps ? max(p.stepMs, 50) : p.stepMs)))
        }
        plan.append(Step(type: .leftMouseUp, point: to, phase: 3, clickState: 1, subtype: 0, delayMs: 0))
        steps = plan
    }

    var focusOk: Bool? = nil
    if p.focus {
        focusOk = postFocusRecord(windowId: p.windowId)
        usleep(50_000)
    }

    let gesture = Int64(Date().timeIntervalSince1970 * 1000) & 0x7FFFFFFF
    var posted = 0
    for step in steps {
        guard let event = CGEvent(mouseEventSource: source, mouseType: step.type,
                                  mouseCursorPosition: CGPoint(x: step.point.x, y: step.point.y),
                                  mouseButton: .left) else {
            print("{\"ok\":false,\"verdict\":\"failed\",\"reason\":\"event-creation-failed\",\"posted\":\(posted)}")
            exit(1)
        }
        let ptr = eventPtr(event)
        func set(_ field: UInt32, _ value: Int64) {
            sky.setIntField?(ptr, field, value)
            if let cgField = CGEventField(rawValue: field) {
                event.setIntegerValueField(cgField, value: value)
            }
        }
        set(0, step.phase)
        set(1, step.clickState)
        set(3, 0)
        set(7, step.subtype)
        set(40, Int64(p.pid))
        if p.windowId != 0 {
            set(51, p.windowId)
            set(91, p.windowId)
            set(92, p.windowId)
        }
        set(58, gesture)
        // Off-screen primer events keep (-1,-1) as their window location;
        // everything else is window-local on macOS 27 (screen - origin).
        let wl = (step.point.x == -1 && step.point.y == -1)
            ? step.point
            : local(step.point, p.origin)
        let route = (p.route == "sky" && !sky.available) ? "public" : p.route
        post(event, pid: p.pid, windowLocal: wl, route: route)
        posted += 1
        if step.delayMs > 0 { usleep(UInt32(step.delayMs) * 1000) }
    }

    let routeUsed = (p.route == "sky" && !sky.available) ? "public(fallback)" : p.route
    print("{\"ok\":true,\"verdict\":\"performed\",\"mode\":\"\(p.mode)\",\"posted\":\(posted),\"route\":\"\(routeUsed)\",\"skyAvailable\":\(sky.available),\"focusRecord\":\(focusOk.map { $0 ? "true" : "false" } ?? "null")}")
}

run(parse(Array(CommandLine.arguments.dropFirst())))

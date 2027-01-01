// Reads who holds keyboard focus and requests it — the #372/#657 halves
// of the B-IME input contract (specs/ime-input.md §5.3, issues #372/#657).
//
//   swiftc -O input-focus.swift -o input-focus
//   ./input-focus read [--pid PID]
//   ./input-focus request --pid PID [--element PATH] [--settle-ms N]
//
// `read` answers the readback half of the three-step focus proof:
// session-stream input has no address, so before anything posts the
// contract must know *who actually holds focus*. It answers through the
// Accessibility API — the frontmost app's AXFocusedUIElement /
// AXFocusedWindow plus the kAXFocused flag on its windows — and prints a
// JSON FocusHolder-shaped record. `--pid` scopes the read to one process
// (useful when the target app is not frontmost).
//
// `request` is the request half (spec §5.3 step 1): it activates the
// target app, marks its main window AXMain/AXFocused, and — when
// `--element` names an elementPath ("Role[idx]/Role[idx]...") — sets
// AXFocused on that element. It prints a JSON receipt reporting what was
// actually set; the contract's readback remains the verdict, so a
// receipt is evidence, never proof. `request` DOES mutate focus — it
// exists only behind the input authorization + mutation gates.
//
// Output is one JSON object on stdout; diagnostics on stderr. `read`
// exits 0 even when focus cannot be proven — the JSON says pid:null
// rather than failing, because "unproven" is a first-class answer the
// contract refuses on, not an error to retry. `request` exits non-zero
// only when the request itself cannot run (bad args, no such process);
// an AX set that returns an error is reported in the receipt instead.
import AppKit
import ApplicationServices
import Foundation

let USAGE = """
usage:
  input-focus read [--pid PID]    print the current focus holder as JSON
  input-focus request --pid PID [--element PATH] [--settle-ms N]
                                 activate the app and set window/element focus
"""

func failUsage(_ message: String) -> Never {
    FileHandle.standardError.write(Data("input-focus: \(message)\n\(USAGE)".utf8))
    exit(2)
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

/// AX attribute values arrive as AnyObject; an AXUIElement is a CF type,
/// so `as?` always "succeeds". Check the type id and bitcast instead.
func asElement(_ value: AnyObject?) -> AXUIElement? {
    guard let value = value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
}

func axString(_ element: AXUIElement, _ name: String) -> String {
    guard let value = attribute(element, name) else { return "" }
    if let s = value as? String { return s }
    if let n = value as? NSNumber { return n.stringValue }
    return "\(value)"
}

/// "Role[index]" path elements from the focused element up to (but not
/// including) the application element — the stable-ish identity the
/// contract's FocusHolder.element carries. Depth-capped; falls back to
/// role-only when the parent chain breaks.
func elementPath(_ element: AXUIElement, app: AXUIElement) -> String? {
    var parts: [String] = []
    var current: AXUIElement? = element
    var depth = 0
    while let el = current, depth < 16 {
        let role = axString(el, kAXRoleAttribute)
        guard !role.isEmpty else { break }
        var label = role
        if let parent = asElement(attribute(el, kAXParentAttribute)) {
            if CFEqual(parent, app) {
                // Top-level element: index among same-role siblings.
                if let siblings = attribute(parent, kAXChildrenAttribute) as? [AXUIElement] {
                    let same = siblings.filter { axString($0, kAXRoleAttribute) == role }
                    if let idx = same.firstIndex(where: { CFEqual($0, el) }) {
                        label = "\(role)[\(idx)]"
                    }
                }
                parts.insert(label, at: 0)
                break
            }
            if let siblings = attribute(parent, kAXChildrenAttribute) as? [AXUIElement] {
                let same = siblings.filter { axString($0, kAXRoleAttribute) == role }
                if let idx = same.firstIndex(where: { CFEqual($0, el) }), same.count > 1 {
                    label = "\(role)[\(idx)]"
                }
            }
        }
        parts.insert(label, at: 0)
        current = asElement(attribute(el, kAXParentAttribute))
        depth += 1
    }
    return parts.isEmpty ? nil : parts.joined(separator: "/")
}

/// The pid of whoever is frontmost. NSWorkspace is the primary source; a
/// plain CLI process can get nil from it (measured in focus-watch.swift),
/// so the WindowServer's frontmost layer-0 window is the fallback — same
/// order the witness uses.
func frontmostPid() -> pid_t? {
    if let app = NSWorkspace.shared.frontmostApplication {
        return app.processIdentifier
    }
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for entry in list {
        guard let layer = entry[kCGWindowLayer as String] as? Int, layer == 0,
              let pid = entry[kCGWindowOwnerPID as String] as? Int32 else { continue }
        return pid
    }
    return nil
}

func readFocus(pid requested: pid_t?) {
    let pid = requested ?? frontmostPid()
    guard let pid else {
        print("{\"pid\":null,\"reason\":\"no frontmost application could be determined\"}")
        return
    }

    let appName: String? = NSRunningApplication(processIdentifier: pid)?.localizedName
    let app = AXUIElementCreateApplication(pid)

    // kAXFocusedUIElement on the application element names the exact
    // element holding keyboard focus; kAXFocusedWindow names the window.
    let focusedElement = asElement(attribute(app, kAXFocusedUIElementAttribute))
    let focusedWindow = asElement(attribute(app, kAXFocusedWindowAttribute))

    // Window-level kAXFocused readback: which window reports AXFocused.
    var focusedWindowIndex: Int? = nil
    if let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] {
        for (index, window) in windows.enumerated() {
            if let flag = attribute(window, kAXFocusedAttribute) as? NSNumber, flag.boolValue {
                focusedWindowIndex = index
                break
            }
        }
    }
    if focusedWindowIndex == nil, let fw = focusedWindow,
       let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement],
       let idx = windows.firstIndex(where: { CFEqual($0, fw) }) {
        focusedWindowIndex = idx
    }

    let element = focusedElement.flatMap { elementPath($0, app: app) }
    let observedAt = ISO8601DateFormatter().string(from: Date())

    func esc(_ s: String?) -> String {
        guard let s = s else { return "null" }
        let escaped = s.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        return "\"\(escaped)\""
    }

    var json = "{\"pid\":\(pid),\"app\":\(esc(appName)),\"element\":\(esc(element)),\"focusedWindowIndex\":"
    json += focusedWindowIndex.map(String.init) ?? "null"
    json += ",\"observedAt\":\"\(observedAt)\"}"
    print(json)
}

// MARK: - request

/// Set a boolean AX attribute; true when the set was accepted.
func setAXFlag(_ element: AXUIElement, _ name: String, _ value: Bool) -> Bool {
    AXUIElementSetAttributeValue(element, name as CFString, value as CFBoolean) == .success
}

/// Resolve an elementPath ("Role[idx]/Role[idx]...", as `elementPath`
/// emits) back to a live AXUIElement. A segment without an index takes
/// the first same-role child — matching how `elementPath` omits the
/// index for single same-role siblings. Any mismatch resolves to nil:
/// the caller reports `elementSet:false`, never guesses an element.
func resolveElementPath(_ path: String, app: AXUIElement) -> AXUIElement? {
    var current = app
    for rawSegment in path.split(separator: "/") {
        let segment = String(rawSegment)
        var role = segment
        var wantedIndex = 0
        if let open = segment.firstIndex(of: "["), segment.hasSuffix("]") {
            role = String(segment[..<open])
            let digits = segment[segment.index(after: open)..<segment.index(before: segment.endIndex)]
            guard let index = Int(digits) else { return nil }
            wantedIndex = index
        }
        guard let children = attribute(current, kAXChildrenAttribute) as? [AXUIElement] else {
            return nil
        }
        let same = children.filter { axString($0, kAXRoleAttribute) == role }
        guard wantedIndex < same.count else { return nil }
        current = same[wantedIndex]
    }
    return current
}

/// The `request` verb: activate the app, mark its main window
/// AXMain/AXFocused, and optionally set AXFocused on a resolved element.
/// Prints a JSON receipt — what was set, honestly — and exits 0; only
/// an unrunnable request (no such process) exits non-zero. The
/// contract's readback stays the verdict.
func requestFocus(pid: pid_t, elementPath: String?, settleMs: Int) {
    guard let running = NSRunningApplication(processIdentifier: pid) else {
        FileHandle.standardError.write(
            Data("input-focus: no running application for pid \(pid)\n".utf8))
        exit(3)
    }

    // Same activation call window-ops.swift's `focus` op uses — the
    // helpers' deployment floor already carries it.
    let activated = running.activate(options: [])
    if settleMs > 0 {
        usleep(useconds_t(settleMs) * 1000)
    }

    let app = AXUIElementCreateApplication(pid)
    var windowSet = false
    var detail: String? = nil
    let mainWindow = asElement(attribute(app, kAXMainWindowAttribute))
        ?? (attribute(app, kAXWindowsAttribute) as? [AXUIElement])?.first
    if let window = mainWindow {
        windowSet =
            setAXFlag(window, kAXMainAttribute, true) &&
            setAXFlag(window, kAXFocusedAttribute, true)
        if !windowSet { detail = "window AXMain/AXFocused set was refused" }
    } else {
        detail = "no window found on the target app"
    }

    var elementSet: Bool? = nil
    if let path = elementPath {
        if let element = resolveElementPath(path, app: app) {
            elementSet = setAXFlag(element, kAXFocusedAttribute, true)
            if elementSet != true {
                detail = "element AXFocused set was refused"
            }
        } else {
            elementSet = false
            detail = "element path did not resolve against the live AX tree"
        }
    }

    let observedAt = ISO8601DateFormatter().string(from: Date())
    func jsonString(_ s: String?) -> String {
        guard let s = s else { return "null" }
        let escaped = s.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        return "\"\(escaped)\""
    }
    let elementField = elementPath.map(jsonString) ?? "null"
    let elementSetField = elementSet.map { $0 ? "true" : "false" } ?? "null"
    print(
        "{\"requested\":true,\"pid\":\(pid),\"activated\":\(activated)," +
        "\"windowSet\":\(windowSet),\"element\":\(elementField)," +
        "\"elementSet\":\(elementSetField),\"detail\":\(jsonString(detail))," +
        "\"observedAt\":\"\(observedAt)\"}")
}

// MARK: - main

let args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { failUsage("missing subcommand") }

switch command {
case "read":
    var requestedPid: pid_t? = nil
    if let i = args.firstIndex(of: "--pid") {
        guard i + 1 < args.count, let pid = pid_t(args[i + 1]), pid > 0 else {
            failUsage("--pid expects a positive integer")
        }
        requestedPid = pid
    }
    readFocus(pid: requestedPid)
case "request":
    guard let i = args.firstIndex(of: "--pid"),
          i + 1 < args.count,
          let pid = pid_t(args[i + 1]), pid > 0 else {
        failUsage("request requires --pid PID")
    }
    var element: String? = nil
    if let j = args.firstIndex(of: "--element") {
        guard j + 1 < args.count, !args[j + 1].isEmpty else {
            failUsage("--element expects a non-empty path")
        }
        element = args[j + 1]
    }
    var settle = 200
    if let k = args.firstIndex(of: "--settle-ms") {
        guard k + 1 < args.count,
              let ms = Int(args[k + 1]), ms >= 0, ms <= 5000 else {
            failUsage("--settle-ms expects an integer between 0 and 5000")
        }
        settle = ms
    }
    requestFocus(pid: pid, elementPath: element, settleMs: settle)
default:
    failUsage("unknown subcommand '\(command)'")
}

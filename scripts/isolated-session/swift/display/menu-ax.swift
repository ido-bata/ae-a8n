// Reads and presses an application's menu bar through the Accessibility
// API directly — the compiled replacement for the osascript System Events
// walk in src/menus/script.ts (#580).
//
//   swiftc -O menu-ax.swift -o menu-ax
//   ./menu-ax list <pid>                 → MB|/I|/TRUNCATED| records
//   ./menu-ax press <pid> <path> <titles> → CLICKED/NOT_FOUND/CHANGED/FAILED/...
//
// `list` emits the exact line protocol parse.ts consumes, with the same
// bounds (200 items per menu level, depth 8) and the same field rules:
// check is 1/0/- (mark char present / attribute present but empty /
// unsupported), shortcut is "cmdchar:modifiers" with either side optional.
//
// `press` re-walks the tree and verifies every level's title against
// `titles` ("|"-joined, one per index in `path`) before AXPress — the
// same refuse-on-change contract as INVOKE_MENU_ITEM_SCRIPT.
//
// Runs inside the target's own session (runInSession) and needs the
// Accessibility grant, same as the input/window-ops helpers.
import ApplicationServices
import Foundation

let maxItemsPerLevel = 200
let maxDepth = 8

func attr(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return result == .success ? value : nil
}

func roleOf(_ element: AXUIElement) -> String {
    (attr(element, kAXRoleAttribute) as? String) ?? ""
}

func text(_ value: AnyObject?) -> String {
    guard let value = value else { return "" }
    if let string = value as? String { return string }
    if let number = value as? NSNumber { return number.stringValue }
    return "\(value)"
}

/// a8nClean: fold line breaks and `|` so one record stays one line.
func clean(_ s: String) -> String {
    s.components(separatedBy: .newlines)
        .joined(separator: " ")
        .replacingOccurrences(of: "|", with: " ")
}

func titleOf(_ element: AXUIElement) -> String {
    let t = attr(element, kAXTitleAttribute)
    if let s = t as? String, !s.isEmpty { return s }
    return text(attr(element, kAXDescriptionAttribute))
}

func enabledFlag(_ element: AXUIElement) -> String {
    guard let v = attr(element, kAXEnabledAttribute) else { return "" }
    return (v as? Bool) == true ? "1" : "0"
}

/// The AXMenu child of a menu bar item or menu item, if any.
func menuChild(of element: AXUIElement) -> AXUIElement? {
    for child in (attr(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
        if roleOf(child) == "AXMenu" { return child }
    }
    return nil
}

func menuItems(of menu: AXUIElement) -> [AXUIElement] {
    (attr(menu, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

struct ItemFields {
    var enabled: String
    var check: String
    var markChar: String
    var shortcut: String
}

func fields(of item: AXUIElement) -> ItemFields {
    var f = ItemFields(enabled: enabledFlag(item), check: "-", markChar: "", shortcut: "")
    var markValue: AnyObject?
    if AXUIElementCopyAttributeValue(item, "AXMenuItemMarkChar" as CFString, &markValue) == .success,
       let markValue {
        let mark = clean(text(markValue))
        if mark.isEmpty {
            f.check = "0"
        } else {
            f.check = "1"
            f.markChar = mark
        }
    }
    var shortcut = ""
    if let cmd = attr(item, "AXMenuItemCmdChar") {
        shortcut = clean(text(cmd))
    }
    if let mods = attr(item, "AXMenuItemCmdModifiers") {
        shortcut += ":" + text(mods)
    }
    f.shortcut = shortcut
    return f
}

/// Depth-first walk emitting `I|` records; returns whether it truncated.
@discardableResult
func walk(_ items: [AXUIElement], pathPrefix: [Int], depth: Int, out: inout [String]) -> Bool {
    var truncated = false
    for (offset, item) in items.enumerated() {
        if offset + 1 > maxItemsPerLevel {
            truncated = true
            break
        }
        let path = pathPrefix + [offset + 1]
        let pathStr = path.map(String.init).joined(separator: ",")
        let f = fields(of: item)
        let submenu = menuChild(of: item)
        let hasSubmenu = submenu.map { !menuItems(of: $0).isEmpty } ?? false
        let title = clean(titleOf(item))
        if hasSubmenu {
            out.append("I|\(pathStr)|\(title)|\(roleOf(item))|\(f.enabled)|\(f.check)|\(f.markChar)|\(f.shortcut)|submenu")
            if depth < maxDepth, let submenu {
                if walk(menuItems(of: submenu), pathPrefix: path, depth: depth + 1, out: &out) {
                    truncated = true
                }
            } else {
                truncated = true
            }
        } else if title.isEmpty {
            out.append("I|\(pathStr)||\(roleOf(item))|\(f.enabled)|\(f.check)|\(f.markChar)|\(f.shortcut)|separator")
        } else {
            out.append("I|\(pathStr)|\(title)|\(roleOf(item))|\(f.enabled)|\(f.check)|\(f.markChar)|\(f.shortcut)|item")
        }
    }
    return truncated
}

func menuBar(of app: AXUIElement) -> AXUIElement? {
    if let bar = attr(app, "AXMenuBar") { return bar as! AXUIElement }
    for child in (attr(app, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
        if roleOf(child) == "AXMenuBar" { return child }
    }
    return nil
}

func application(_ pid: Int32) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    // A dead pid still yields an element; the first real read fails.
    var pidOut: pid_t = 0
    guard AXUIElementGetPid(app, &pidOut) == .success, pidOut == pid else { return nil }
    return app
}

func cmdList(_ pid: Int32) -> Int32 {
    guard let app = application(pid) else {
        print("MISSING")
        return 0
    }
    guard let bar = menuBar(of: app) else {
        print("NOMENUBAR")
        return 0
    }
    let barItems = (attr(bar, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    var out: [String] = []
    for (index, mbi) in barItems.enumerated() {
        let n = index + 1
        out.append("MB|\(n)|\(clean(titleOf(mbi)))|\(roleOf(mbi))|\(enabledFlag(mbi))")
        if let menu = menuChild(of: mbi) {
            if walk(menuItems(of: menu), pathPrefix: [n], depth: 1, out: &out) {
                out.append("TRUNCATED|1")
            }
        }
    }
    print(out.joined(separator: "\n"))
    return 0
}

/// Resolves the element at `path` inside the menu bar, verifying each
/// level's cleaned title against `titles`. Returns the final item, or
/// nil plus a status string on refusal.
func resolvePath(
    _ app: AXUIElement,
    path: [Int],
    titles: [String],
) -> (element: AXUIElement?, status: String) {
    guard path.count >= 2, titles.count == path.count else { return (nil, "CHANGED") }
    guard let bar = menuBar(of: app) else { return (nil, "NOMENUBAR") }
    let barItems = (attr(bar, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    let mbiIndex = path[0] - 1
    guard mbiIndex >= 0, mbiIndex < barItems.count else { return (nil, "NOT_FOUND") }
    var current = barItems[mbiIndex]
    guard clean(titleOf(current)) == titles[0] else { return (nil, "CHANGED") }
    for level in 1..<path.count {
        guard let menu = menuChild(of: current) else { return (nil, "NOT_FOUND") }
        let items = menuItems(of: menu)
        let idx = path[level] - 1
        guard idx >= 0, idx < items.count else { return (nil, "NOT_FOUND") }
        current = items[idx]
        guard clean(titleOf(current)) == titles[level] else { return (nil, "CHANGED") }
    }
    return (current, "OK")
}

func cmdPress(_ pid: Int32, pathArg: String, titlesArg: String) -> Int32 {
    guard let app = application(pid) else {
        print("MISSING")
        return 0
    }
    let path = pathArg.split(separator: ",").compactMap { Int($0) }
    let titles = titlesArg.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
    // A leading empty title is legitimate (bar items can be untitled);
    // keep parity with the osascript split which also keeps empties.
    let (element, status) = resolvePath(app, path: path, titles: titles)
    guard status == "OK", let element else {
        print(status)
        return 0
    }
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    print(result == .success ? "CLICKED" : "FAILED")
    return 0
}

let args = CommandLine.arguments
guard args.count >= 3, let pid = Int32(args[2]) else {
    FileHandle.standardError.write("usage: menu-ax list|press <pid> [path titles]\n".data(using: .utf8)!)
    exit(2)
}
switch args[1] {
case "list":
    exit(cmdList(pid))
case "press":
    guard args.count >= 5 else {
        FileHandle.standardError.write("usage: menu-ax press <pid> <indexPath> <expectedTitles>\n".data(using: .utf8)!)
        exit(2)
    }
    exit(cmdPress(pid, pathArg: args[3], titlesArg: args[4]))
default:
    FileHandle.standardError.write("unknown subcommand: \(args[1])\n".data(using: .utf8)!)
    exit(2)
}

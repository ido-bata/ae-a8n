// Prints AX frames (global points) for menu bar items and for the item
// subtree under a title path — the geometry probe for pointer-press
// menu experiments.
//
//   swiftc -O menu-frame.swift -o menu-frame
//   ./menu-frame <pid> [title1 title2 ...]
//
// No titles → list menu bar items with frames.
// With titles → resolve bar item + descend menus by title, then list
// that menu's direct items with frames (only meaningful while the menu
// is open — closed menus may vend zero frames).
import ApplicationServices
import Foundation

func attr(_ e: AXUIElement, _ n: String) -> AnyObject? {
    var v: AnyObject?
    return AXUIElementCopyAttributeValue(e, n as CFString, &v) == .success ? v : nil
}
func role(_ e: AXUIElement) -> String { (attr(e, kAXRoleAttribute) as? String) ?? "" }
func title(_ e: AXUIElement) -> String {
    if let t = attr(e, kAXTitleAttribute) as? String, !t.isEmpty { return t }
    return (attr(e, kAXDescriptionAttribute) as? String) ?? ""
}
func frame(_ e: AXUIElement) -> String {
    var pos = CGPoint.zero, size = CGSize.zero
    if let p = attr(e, kAXPositionAttribute) {
        AXValueGetValue(p as! AXValue, .cgPoint, &pos)
    }
    if let s = attr(e, kAXSizeAttribute) {
        AXValueGetValue(s as! AXValue, .cgSize, &size)
    }
    return "\(Int(pos.x)),\(Int(pos.y)),\(Int(size.width)),\(Int(size.height))"
}
func menuChild(_ e: AXUIElement) -> AXUIElement? {
    for c in (attr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where role(c) == "AXMenu" {
        return c
    }
    return nil
}
func items(_ menu: AXUIElement) -> [AXUIElement] {
    (attr(menu, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

let args = CommandLine.arguments
guard args.count >= 2, let pid = Int32(args[1]) else { exit(2) }
let app = AXUIElementCreateApplication(pid)
var bar: AXUIElement? = nil
if let v = attr(app, "AXMenuBar") { bar = v as! AXUIElement }
if bar == nil {
    for c in (attr(app, kAXChildrenAttribute) as? [AXUIElement]) ?? [] where role(c) == "AXMenuBar" {
        bar = c
        break
    }
}
guard let bar else { print("NOMENUBAR"); exit(0) }
let barItems = (attr(bar, kAXChildrenAttribute) as? [AXUIElement]) ?? []

func printItems(_ menu: AXUIElement, prefix: [String]) {
    for it in items(menu) {
        print("\((prefix + [title(it)]).joined(separator: ">"))|\(role(it))|\(frame(it))")
    }
}

if args.count == 2 {
    for mbi in barItems {
        print("\(title(mbi))|AXMenuBarItem|\(frame(mbi))")
    }
} else {
    // Resolve titles[3...] as bar title + submenu/item titles.
    var wanted = Array(args.dropFirst(2))
    guard let barTitle = wanted.first else { exit(2) }
    wanted.removeFirst()
    guard let mbi = barItems.first(where: { title($0) == barTitle }),
          let menu = menuChild(mbi) else { print("NOMATCH"); exit(0) }
    var cur = menu
    for t in wanted.dropLast() {
        guard let sub = items(cur).first(where: { title($0) == t && role($0) == "AXMenuItem" }),
              let subMenu = menuChild(sub) else { print("NOMATCH"); exit(0) }
        cur = subMenu
    }
    // List direct items of the resolved menu (frames valid only when open).
    printItems(cur, prefix: [barTitle] + wanted.dropLast())
}

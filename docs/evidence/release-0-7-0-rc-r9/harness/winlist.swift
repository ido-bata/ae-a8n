import CoreGraphics
import Foundation
let pid = Int32(CommandLine.arguments[1])!
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
var out: [[String: Any]] = []
for w in list {
    if let owner = w[kCGWindowOwnerPID as String] as? Int32, owner == pid {
        out.append([
            "title": w[kCGWindowName as String] as? String ?? NSNull(),
            "layer": w[kCGWindowLayer as String] as? Int ?? -1,
            "bounds": w[kCGWindowBounds as String] ?? NSNull(),
            "wid": w[kCGWindowNumber as String] as? Int ?? -1,
        ])
    }
}
print(String(data: try! JSONSerialization.data(withJSONObject: out), encoding: .utf8)!)

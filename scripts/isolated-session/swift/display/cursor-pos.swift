// Prints the current cursor location as JSON — a read-only probe for
// input-independence measurements (#509, ADR-0010 amendment 2026-12-03).
//
//   swiftc -O cursor-pos.swift -o cursor-pos
//   ./cursor-pos   →   {"x":123.0,"y":456.0}
//
// `CGEvent(source: nil)?.location` is the session cursor position in
// global display points; reading it moves nothing and posts nothing.
import CoreGraphics
import Foundation

let location = CGEvent(source: nil)?.location ?? .zero
let object: [String: Double] = ["x": location.x, "y": location.y]
if let data = try? JSONSerialization.data(withJSONObject: object),
   let text = String(data: data, encoding: .utf8) {
    print(text)
}

import Foundation
import CoreFoundation

final class TestElement {}
typealias AXUIElement = TestElement
struct TestApplication { let processIdentifier: Int32 }
final class NSWorkspace {
    static let shared = NSWorkspace()
    var frontmostApplication: TestApplication?
}

let editor = TestElement()
let otherEditor = TestElement()
var focused = editor
var accessibilityApplied = false
var focusAllowed = true
var eventsAllowed = true
var posts: [String] = []

final class CapturedTarget {
    let pid: Int32 = 42
    let frozen = true
    func didInsertText(into element: AXUIElement) {}
    func didFailInsertion() {}
    func waitUntilFocused(_ element: AXUIElement) -> Bool { focusAllowed }
}

func AXUIElementCreateApplication(_ pid: Int32) -> AXUIElement { editor }
func focusedEditableElement(in app: AXUIElement, expectedPid: Int32) -> AXUIElement? { focused }
func CFEqual(_ left: AXUIElement, _ right: AXUIElement) -> Bool { left === right }
func editableTextValue(_ element: AXUIElement) -> String? { "Unchanged accessibility cache" }
func editableSelectedTextRange(_ element: AXUIElement) -> CFRange? { CFRange(location: 29, length: 0) }
func focusForBackgroundEditing(_ element: AXUIElement) -> Bool { focusAllowed }
func replaceSelectedTextUsingAccessibility(_ text: String, element: AXUIElement,
                                         previousValue: String?, previousRange: CFRange?) -> Bool {
    accessibilityApplied
}
func postUnicode(_ text: String, toPid pid: Int32? = nil) -> Bool {
    posts.append(pid.map(String.init) ?? "global")
    return eventsAllowed
}
func usleep(_ microseconds: Int) {}

// PRODUCTION_ROUTING

func run(frontmost: Int32 = 42, changedFocus: Bool = false, applied: Bool = false,
         canFocus: Bool = true, canPost: Bool = true) -> [String: Any] {
    NSWorkspace.shared.frontmostApplication = TestApplication(processIdentifier: frontmost)
    focused = changedFocus ? otherEditor : editor
    accessibilityApplied = applied
    focusAllowed = canFocus
    eventsAllowed = canPost
    posts = []
    let ok = insertTextIntoCapturedTarget("Refined dictation", target: CapturedTarget(), element: editor)
    return ["ok": ok, "posts": posts]
}

var results: [String: Any] = [:]
results["foregroundStale"] = run()
results["backgroundStale"] = run(frontmost: 99)
results["changedFocus"] = run(changedFocus: true)
results["accessibilityApplied"] = run(frontmost: 99, applied: true)
results["focusFailed"] = run(frontmost: 99, canFocus: false)
results["eventFailed"] = run(canPost: false)
print(String(data: try JSONSerialization.data(withJSONObject: results), encoding: .utf8)!)

import SwiftUI

// Exercise a real SwiftUI binding separately from the AppKit delegate.
@MainActor
final class Search: ObservableObject {
    @Published var query = "" {
        didSet { changes += 1; save() }
    }
    @Published var result = "No search yet"
    var changes = 0, clicks = 0, sequence = 0
    var submitted = ""
    let variant: String
    let delay: Int
    var save: () -> Void = {}
    weak var window: NSWindow?

    init(variant: String, delay: Int) {
        self.variant = variant
        self.delay = delay
    }

    var safeQuery: String { variant == "secure" ? "[REDACTED]" : query }

    func submit() {
        clicks += 1
        submitted = safeQuery
        save()
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(delay)) { [self] in
            sequence += 1
            result = "Results for " + submitted
            if variant == "rename" { window?.title = "Renamed" }
            save()
        }
    }
}

struct SearchView: View {
    @ObservedObject var model: Search
    var body: some View {
        VStack {
            Group {
                if model.variant == "secure" {
                    SecureField("Search", text: $model.query)
                } else {
                    TextField("Search", text: $model.query)
                }
            }
            .accessibilityIdentifier("search-field")
            .disabled(model.variant == "readonly")
            Button("Search", action: model.submit)
                .accessibilityIdentifier("search-button")
                .disabled(model.variant == "disabled")
            Text(model.result).accessibilityIdentifier("result-label")
        }.padding().frame(width: 340, height: 170)
    }
}

@main
@MainActor
final class Fixture: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let args = CommandLine.arguments
    var models: [Search] = []
    var windows: [NSWindow] = []
    var activations = 0, keyChanges = 0
    static func main() {
        guard CommandLine.arguments.count == 8,
              CommandLine.arguments[3] == "--background-search",
              CommandLine.arguments[4] == "--variant",
              CommandLine.arguments[6] == "--delay-ms" else { exit(2) }
        let app = NSApplication.shared
        let delegate = Fixture()
        app.setActivationPolicy(.accessory)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func save() {
        let records: [[String: Any]] = zip(models, windows).map { model, window in
            ["title": window.title, "nativeWindowId": window.windowNumber,
             "query": model.safeQuery, "changes": model.changes, "clicks": model.clicks,
             "submitted": model.submitted, "result": model.result, "sequence": model.sequence]
        }
        let data: [String: Any] = ["pid": getpid(), "finishedLaunching": records.count == 2,
            "activations": activations, "keyChanges": keyChanges, "windows": records]
        try! JSONSerialization.data(withJSONObject: data)
            .write(to: URL(fileURLWithPath: args[1]), options: .atomic)
    }

    func addWindow() {
        let variant = args[5]
        let first = windows.isEmpty || variant == "overlap"
        let window = NSWindow(contentRect: NSRect(x: first ? 70 : 430, y: 150, width: 340, height: 170),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = variant == "untitled" ? "" : (first ? "Background A" : "Background B")
        window.isReleasedWhenClosed = false
        window.delegate = self
        let model = Search(variant: variant, delay: Int(args[7])!)
        model.window = window
        model.save = { [weak self] in self?.save() }
        models.append(model)
        windows.append(window)
        window.contentView = NSHostingView(rootView: SearchView(model: model))
        window.orderFront(nil)
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        addWindow()
        addWindow()
        save()
        Timer.scheduledTimer(timeInterval: 0.04, target: self, selector: #selector(command), userInfo: nil, repeats: true)
    }

    @objc func command() {
        let url = URL(fileURLWithPath: args[2])
        guard let data = try? Data(contentsOf: url),
              let cmd = try? JSONDecoder().decode([String: String].self, from: data) else { return }
        try? FileManager.default.removeItem(at: url)
        if windows.count == 2 {
            windows.removeLast().close()
            models.removeLast()
        }
        if cmd["command"] == "reopen" { addWindow() }
        save()
    }

    func applicationDidBecomeActive(_ note: Notification) { activations += 1; save() }
    func windowDidBecomeKey(_ note: Notification) { keyChanges += 1; save() }
    func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool { false }
}

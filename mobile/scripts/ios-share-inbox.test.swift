import Foundation

// Run by configure-ios-project.test.mjs using an isolated temporary container.
// This exercises the real shared store without enabling App Groups on a Mac.
@main
enum InboxTest {
    static func main() throws {
        let base = URL(fileURLWithPath: CommandLine.arguments[1])
        let inbox = try CogniaShareInbox(container: base)
        let id = UUID()
        let temporary = try inbox.start(id)
        let hidden = try inbox.pending()
        precondition(hidden.isEmpty)

        let source = base.appendingPathComponent("test")
        let bytes = Data(repeating: 3, count: CogniaShareInbox.maxBytes)
        try bytes.write(to: source)
        let accepted = CogniaShareInbox.copy(
            source, into: temporary, index: 0, name: "file", mime: "text/plain"
        )
        precondition(accepted.size == bytes.count)
        try (bytes + Data([3])).write(to: source)
        let rejected = CogniaShareInbox.copy(
            source, into: temporary, index: 1, name: "file", mime: "text/plain"
        )
        precondition(rejected.skipped == "too_large")
        try inbox.publish(
            .init(title: "Subject", text: "Message", items: [accepted, rejected]),
            from: temporary, id: id
        )

        let manifest = try inbox.read(id)
        precondition(manifest?.title == "Subject" && manifest?.items.count == 2)
        let broken = UUID()
        let staging = try inbox.start(broken)
        try inbox.publish(.init(text: "corrupt"), from: staging, id: broken)
        let manifestURL = URL(fileURLWithPath: inbox.path(broken, index: 0))
            .deletingLastPathComponent().appendingPathComponent("manifest.json")
        try Data("{".utf8).write(to: manifestURL)
        let pending = try inbox.pending()
        precondition(pending.count == 1 && pending.first?.id == id)
        let saved = try Data(contentsOf: URL(fileURLWithPath: inbox.path(id, index: 0)))
        precondition(saved == bytes)
        precondition(!FileManager.default.fileExists(atPath: inbox.path(id, index: 1)))
        try inbox.release(id)
        let afterRelease = try inbox.pending()
        precondition(afterRelease.isEmpty)

        let stale = UUID()
        let stage = try inbox.start(stale)
        try inbox.publish(.init(text: "Message"), from: stage, id: stale)
        let old = URL(fileURLWithPath: inbox.path(stale, index: 0)).deletingLastPathComponent()
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: 1)], ofItemAtPath: old.path
        )
        let expired = try inbox.pending()
        precondition(expired.isEmpty && !FileManager.default.fileExists(atPath: old.path))
    }
}

import Foundation

/// The extension and main app share this inbox only. The extension publishes a
/// complete directory by rename, so a reader never observes a partial manifest.
struct CogniaShareInbox {
    struct Item: Codable {
        let name: String
        let mimeType: String
        var size: Int?
        var skipped: String?
    }

    struct Manifest: Codable {
        var createdAt = Date().timeIntervalSince1970 * 1000
        var title: String?
        var text: String?
        var url: String?
        var items: [Item] = []
    }

    static let maxItems = 6
    static let maxBytes = 10 * 1024 * 1024
    static let maxCharacters = 65_536
    // Complete protection is available in the iOS app container. The same
    // inbox can be exercised on macOS without an iOS provisioning profile.
    #if os(iOS)
    private static let protection: Data.WritingOptions = .completeFileProtection
    #else
    private static let protection: Data.WritingOptions = []
    #endif
    private let root: URL
    private let files = FileManager.default

    init(container: URL) throws {
        root = container.appendingPathComponent("ShareInbox", isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: true)
        var directory = root
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
    }

    static func shared() throws -> Self {
        guard let container = FileManager.default.containerURL(
            forSecurityApplicationGroupIdentifier: "group.com.cognia.mobile.share"
        ) else { throw CocoaError(.fileNoSuchFile) }
        return try Self(container: container)
    }

    func start(_ id: UUID) throws -> URL {
        let directory = root.appendingPathComponent(".pending-" + id.uuidString, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: false)
        return directory
    }

    func publish(_ manifest: Manifest, from directory: URL, id: UUID) throws {
        try JSONEncoder().encode(manifest).write(
            to: directory.appendingPathComponent("manifest.json"), options: Self.protection
        )
        try files.moveItem(at: directory, to: root.appendingPathComponent(id.uuidString))
    }

    func pending() throws -> [(id: UUID, createdAt: Double)] {
        var shares: [(id: UUID, createdAt: Double)] = []
        let cutoff = Date().addingTimeInterval(-7 * 24 * 3600)
        for dir in try files.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey]) {
            if let updated = try? dir.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
               updated < cutoff {
                try? files.removeItem(at: dir)
                continue
            }
            guard let id = UUID(uuidString: dir.lastPathComponent), let value = try? read(id) else { continue }
            shares.append((id, value.createdAt))
        }
        return shares.sorted { $0.createdAt < $1.createdAt }
    }

    func read(_ id: UUID) throws -> Manifest? {
        let url = root.appendingPathComponent(id.uuidString).appendingPathComponent("manifest.json")
        guard files.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: url))
    }

    func path(_ id: UUID, index: Int) -> String {
        root.appendingPathComponent(id.uuidString).appendingPathComponent("file-\(index)").path
    }

    func release(_ id: UUID) throws {
        let directory = root.appendingPathComponent(id.uuidString)
        if files.fileExists(atPath: directory.path) { try files.removeItem(at: directory) }
    }

    /// Called inside the provider's completion handler, before its temporary
    /// URL expires. Read in small chunks to bound the extension's memory use.
    static func copy(_ source: URL, into directory: URL, index: Int, name: String, mime: String) -> Item {
        let output = directory.appendingPathComponent("file-\(index)")
        var item = Item(name: name, mimeType: mime)
        do {
            let input = try FileHandle(forReadingFrom: source)
            defer { try? input.close() }
            try Data().write(to: output, options: protection)
            let destination = try FileHandle(forWritingTo: output)
            defer { try? destination.close() }
            var size = 0
            while let chunk = try input.read(upToCount: 64 * 1024), !chunk.isEmpty {
                size += chunk.count
                if size > maxBytes {
                    item.skipped = "too_large"
                    try FileManager.default.removeItem(at: output)
                    return item
                }
                try destination.write(contentsOf: chunk)
            }
            item.size = size
        } catch {
            try? FileManager.default.removeItem(at: output)
            item.skipped = "unreadable"
        }
        return item
    }
}

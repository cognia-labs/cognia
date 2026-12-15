import Social
import UIKit
import UniformTypeIdentifiers

/// The system sheet confirms the handoff. The user chooses a conversation in
/// the authenticated app the next time it is opened or brought to the front.
final class ShareViewController: SLComposeServiceViewController {
    override func didSelectPost() {
        guard let context = extensionContext else { return }
        let inputs = context.inputItems.compactMap { $0 as? NSExtensionItem }
        let text = contentText ?? ""
        Task {
            do {
                try await Self.save(inputs, text: text)
                context.completeRequest(returningItems: nil)
            } catch {
                context.cancelRequest(withError: error)
            }
        }
    }

    private nonisolated static func save(_ inputs: [NSExtensionItem], text: String) async throws {
        let inbox = try CogniaShareInbox.shared()
        let id = UUID()
        let temporary = try inbox.start(id)
        var manifest = CogniaShareInbox.Manifest()
        do {
            let editedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            var lines = [editedText]
            if let title = inputs.first?.attributedTitle?.string {
                manifest.title = String(title.prefix(CogniaShareInbox.maxCharacters))
            }
            for provider in inputs.flatMap({ $0.attachments ?? [] }) {
                let isFile = provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
                if !isFile && provider.hasItemConformingToTypeIdentifier(UTType.url.identifier),
                   let url = await link(provider), ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
                    if !lines.contains(url.absoluteString) {
                        manifest.url = String(url.absoluteString.prefix(CogniaShareInbox.maxCharacters))
                    }
                } else if !isFile && provider.suggestedName == nil &&
                            provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    // The system editor can already contain this text. Do
                    // not append the original selection to the user's edit.
                    if editedText.isEmpty, let content = await plainText(provider), !lines.contains(content) {
                        lines.append(String(content.prefix(CogniaShareInbox.maxCharacters)))
                    }
                } else {
                    let file = await copy(provider, into: temporary, index: manifest.items.count)
                    manifest.items.append(file)
                }
            }
            let body = lines.filter { !$0.isEmpty }.joined(separator: "\n")
            if !body.isEmpty { manifest.text = String(body.prefix(CogniaShareInbox.maxCharacters)) }
            guard manifest.text != nil || manifest.url != nil || manifest.items.contains(where: { $0.size != nil })
            else { throw CocoaError(.fileReadUnknown) }
            try inbox.publish(manifest, from: temporary, id: id)
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    private nonisolated static func link(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            provider.loadObject(ofClass: NSURL.self) { object, _ in
                continuation.resume(returning: object as? URL)
            }
        }
    }

    private nonisolated static func plainText(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            provider.loadObject(ofClass: NSString.self) { object, _ in
                continuation.resume(returning: object as? String)
            }
        }
    }

    private nonisolated static func copy(
        _ provider: NSItemProvider, into directory: URL, index: Int
    ) async -> CogniaShareInbox.Item {
        let type = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
            .first { $0.conforms(to: .data) && !$0.conforms(to: .url) } ?? .data
        let suggested = (provider.suggestedName ?? "").split(whereSeparator: { $0 == "/" || $0 == "\\" })
            .last.map { String($0.prefix(120)) } ?? "item-\(index + 1)"
        let ext = (suggested as NSString).pathExtension
        let name = ext.isEmpty ? suggested + (type.preferredFilenameExtension.map { "." + $0 } ?? "") : suggested
        let mime = type.preferredMIMEType ?? UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        guard index < CogniaShareInbox.maxItems else {
            return .init(name: name, mimeType: mime, skipped: "too_many")
        }
        return await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { source, _ in
                guard let source else {
                    continuation.resume(returning: .init(name: name, mimeType: mime, skipped: "unreadable"))
                    return
                }
                continuation.resume(returning: CogniaShareInbox.copy(source, into: directory, index: index, name: name, mime: mime))
            }
        }
    }
}

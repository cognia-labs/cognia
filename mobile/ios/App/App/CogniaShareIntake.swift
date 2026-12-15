import Capacitor
import Foundation

@objc(CogniaShareIntakePlugin)
public final class CogniaShareIntakePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CogniaShareIntakePlugin"
    public let jsName = "CogniaShareIntake"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pending", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "take", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
    ]
    private let queue = DispatchQueue(label: "com.cognia.mobile.share-intake", qos: .userInitiated)

    @objc func pending(_ call: CAPPluginCall) {
        queue.async {
            do {
                let shares = try CogniaShareInbox.shared().pending().map { entry -> [String: Any] in
                    ["shareId": entry.id.uuidString, "createdAt": entry.createdAt]
                }
                call.resolve(["shares": shares])
            } catch { call.reject("Unable to list pending shares", nil, error) }
        }
    }

    @objc func take(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("shareId") ?? "") else {
            call.reject("Invalid share id")
            return
        }
        queue.async {
            do {
                let inbox = try CogniaShareInbox.shared()
                guard let manifest = try inbox.read(id) else {
                    call.resolve(["status": "missing"])
                    return
                }
                let items = manifest.items.enumerated().map { index, item -> [String: Any] in
                    var value: [String: Any] = ["name": item.name, "mimeType": item.mimeType]
                    value["size"] = item.size
                    if let reason = item.skipped {
                        value["skipped"] = reason
                    } else {
                        value["path"] = inbox.path(id, index: index)
                    }
                    return value
                }
                var result: [String: Any] = ["status": "ready", "items": items]
                result["text"] = manifest.text
                result["url"] = manifest.url
                result["title"] = manifest.title
                call.resolve(result)
            } catch { call.reject("Unable to read share", nil, error) }
        }
    }

    @objc func release(_ call: CAPPluginCall) {
        guard let id = UUID(uuidString: call.getString("shareId") ?? "") else {
            call.reject("Invalid share id")
            return
        }
        queue.async {
            do {
                try CogniaShareInbox.shared().release(id)
                call.resolve()
            } catch { call.reject("Unable to release share", nil, error) }
        }
    }
}

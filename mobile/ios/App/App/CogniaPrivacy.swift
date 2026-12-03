import Capacitor
import UIKit

/// Keeps a screen that shows a secret out of the app switcher (lib/capacitor/privacy-screen.ts,
/// F23): a recovery key, a backup passphrase, provider keys, the unlock screen, a pairing
/// invitation. The web layer keeps one reference count across its sensitive screens and sends
/// the result here.
///
/// iOS gives apps no public way to refuse a screenshot. What an app does control is what the
/// app switcher snapshot shows: the system takes it after `applicationWillResignActive`, so
/// while a sensitive screen is up `CogniaPrivacyShield` covers the window there and removes the
/// cover once the app is active again (AppDelegate; the shell has no scene delegate).
@objc(CogniaPrivacyPlugin)
public final class CogniaPrivacyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CogniaPrivacyPlugin"
    public let jsName = "CogniaPrivacy"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setSensitive", returnType: CAPPluginReturnPromise),
    ]

    @objc func setSensitive(_ call: CAPPluginCall) {
        guard let on = call.getBool("on") else {
            call.reject("on is required")
            return
        }
        DispatchQueue.main.async {
            CogniaPrivacyShield.shared.sensitive = on
            call.resolve(["sensitive": on])
        }
    }
}

/// The cover over a sensitive screen while the app is not active. Main thread only.
final class CogniaPrivacyShield {
    static let shared = CogniaPrivacyShield()

    /// Whether a sensitive screen is shown, as the web layer last said.
    var sensitive = false
    private(set) var cover: UIView?

    /// From `applicationWillResignActive`: cover the window before the switcher snapshot.
    func willResignActive(window: UIWindow?) {
        guard sensitive, cover == nil, let window else { return }
        let view = Self.makeCover(frame: window.bounds)
        window.addSubview(view)
        cover = view
    }

    /// From `applicationDidBecomeActive`.
    func didBecomeActive() {
        cover?.removeFromSuperview()
        cover = nil
    }

    /// The launch artwork on the launch background, as LaunchScreen.storyboard draws it.
    static func makeCover(frame: CGRect) -> UIView {
        let view = UIImageView(frame: frame)
        view.image = UIImage(named: "Splash")
        view.contentMode = .scaleAspectFill
        view.clipsToBounds = true
        view.backgroundColor = UIColor(
            red: 0.0039215686274509803,
            green: 0.023529411764705882,
            blue: 0.11764705882352941,
            alpha: 1
        )
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.accessibilityIdentifier = "cognia-privacy-cover"
        return view
    }
}

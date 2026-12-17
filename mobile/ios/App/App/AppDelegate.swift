// iOS UIApplicationDelegate entrypoint for the Cognia Capacitor mobile shell.
// Wires crash collection, privacy screen shielding, remote push tokens, and deep links.

import UIKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        CogniaCrashCollector.shared.install()
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(name: .capacitorDidRegisterForRemoteNotifications, object: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(name: .capacitorDidFailToRegisterForRemoteNotifications, object: error)
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Cover a sensitive screen before the app switcher takes its snapshot (CogniaPrivacy.swift).
        CogniaPrivacyShield.shared.willResignActive(window: window)
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Capacitor plugins manage their own background teardown.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Privacy shield removal is handled in applicationDidBecomeActive.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        CogniaPrivacyShield.shared.didBecomeActive()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // No additional native teardown required on termination.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Forward custom URL scheme launches to Capacitor's App plugin.
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Forward Universal Links and Handoff activities to Capacitor's App plugin.
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

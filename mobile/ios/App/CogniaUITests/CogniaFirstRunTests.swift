import XCTest

final class CogniaFirstRunTests: XCTestCase {
    @MainActor
    func testStandaloneWorkspaceAndShareDraftSurviveRelaunch() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()

        let web = app.webViews.firstMatch
        XCTAssertTrue(web.waitForExistence(timeout: 30))
        let entry = web.descendants(matching: .any).matching(
            NSPredicate(format: "label IN %@", ["Continue offline", "Use my own key"])
        ).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 45))
        if entry.label == "Continue offline" {
            entry.tap()
        }
        let standalone = web.switches["Use my own key"]
        XCTAssertTrue(standalone.waitForExistence(timeout: 30))
        let paired = web.switches["Pair with a desktop"]
        XCTAssertTrue(paired.exists)
        XCTAssertEqual(standalone.value as? String, "0")
        XCTAssertEqual(paired.value as? String, "0")
        let configure = web.buttons["I'll configure it myself"]
        XCTAssertFalse(configure.isEnabled)
        standalone.tap()
        XCTAssertTrue(configure.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertEqual(standalone.value as? String, "1")
        XCTAssertEqual(paired.value as? String, "0")
        configure.tap()

        let next = web.buttons["Continue"]
        XCTAssertTrue(next.waitForExistence(timeout: 20))
        next.tap()
        let starter = web.buttons.matching(
            NSPredicate(format: "label BEGINSWITH %@", "Summarize a web page")
        ).firstMatch
        XCTAssertTrue(starter.waitForExistence(timeout: 20))
        XCTAssertFalse(starter.isEnabled)
        web.buttons["Skip for now"].tap()
        let conversations = web.descendants(matching: .any)["Conversations"].firstMatch
        XCTAssertTrue(conversations.waitForExistence(timeout: 30))

        let link = try XCTUnwrap(URL(string: "cognia://share?title=Field%20notes&text=Salt%20%26%20sea"))
        app.open(link)
        let inbox = web.buttons["Inbox draft"]
        XCTAssertTrue(inbox.waitForExistence(timeout: 30))
        XCTAssertTrue(web.staticTexts["Field notes"].exists)
        XCTAssertTrue(web.staticTexts["Salt & sea"].exists)
        inbox.tap()
        let draft = web.textViews.matching(
            NSPredicate(format: "value == %@", "Field notes\nSalt & sea")
        ).firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 20))

        app.terminate()
        app.launch()
        XCTAssertTrue(conversations.waitForExistence(timeout: 45))
        XCTAssertFalse(standalone.exists)
        let navigation = web.descendants(matching: .any)["Open navigation"].firstMatch
        XCTAssertTrue(navigation.waitForExistence(timeout: 15))
        navigation.tap()
        let saved = web.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Field notes")).firstMatch
        XCTAssertTrue(saved.waitForExistence(timeout: 20))
        saved.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 20))
    }
}

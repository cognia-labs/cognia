use std::collections::HashMap;

use tauri::{
    menu::{
        AboutMetadataBuilder, IsMenuItem, MenuBuilder, MenuItemBuilder, MenuItemKind,
        PredefinedMenuItem, SubmenuBuilder,
    },
    App, Emitter, Listener, Manager, Runtime,
};

const TOGGLE_RIGHT_SIDEBAR_MENU_ID: &str = "toggle-right-sidebar";
const TOGGLE_TERMINAL_MENU_ID: &str = "toggle-terminal";
/// Handled here. The renderer never hears of it.
const QUIT_MENU_ID: &str = "quit";

/// The renderer's text for this menu in the app's language, as `{id: label}`
/// (`lib/desktop/native-menu-labels.ts`). An event rather than a command: there
/// is nothing to answer, and it only makes sense inside this app.
const LABELS_EVENT: &str = "native-menu://labels";

// `MENU_IDS` lives in `crate::commands` so the `menu_action_ids` Tauri
// command can be registered on every platform — see
// `commands::MENU_IDS` and `commands::menu_action_ids`.

/// One native Go-menu entry: `(menu id, English label)`.
///
/// There is deliberately no accelerator column. A native
/// `CmdOrCtrl+<digit>` accelerator is taken by the OS menu before the
/// webview sees the key, so the Go menu's old ⌘1–⌘8 shadowed the workbench
/// activity shortcuts (`lib/shortcuts/app-catalog.ts`, ⌘1–⌘7). Pinned rail
/// destinations have ⌥1–⌥9 in the renderer instead.
type GoMenuItem = (&'static str, &'static str);

/// The native Go submenu, section by section — a separator goes between
/// sections. Mirrors `lib/desktop/go-menu.ts:GO_MENU_SECTIONS` id for id and
/// section for section: that table derives one `go-<id>` per entry of the
/// navigation catalog (`packages/plugin-contract/src/types/shell/sidebar.ts:SIDEBAR_NAV_META`) plus
/// `go-dms`, `go-canvas` and `go-settings`, and the in-app Menubar and
/// hamburger render it. Labels are the rail's `desktop.guildRail.*` English
/// strings. `lib/desktop/menu-actions.test.ts` parses this table and fails
/// when an id, the order, a section break or an English label drifts.
///
/// Every id here must be in `commands::MENU_IDS` and vice versa: the tests
/// below pin that, and `lib/desktop/menu-actions.test.ts` pins `MENU_IDS`
/// against the renderer's list.
const GO_MENU_SECTIONS: &[&[GoMenuItem]] = &[
    &[
        ("go-inbox", "Inbox"),
        ("go-workflows", "Workflows"),
        ("go-sites", "Sites"),
        ("go-twin", "Digital twin"),
        ("go-agents", "Agents"),
        ("go-skills", "Skills"),
        ("go-plugins", "Plugins"),
        ("go-squads", "Squads"),
        ("go-scheduler", "Scheduler"),
        ("go-discover", "Discover"),
    ],
    &[
        ("go-issues", "Issues"),
        ("go-templates", "Templates"),
        ("go-goals", "Goals"),
        ("go-browser", "Browser"),
    ],
    &[
        ("go-a2ui", "Mini-Apps"),
        ("go-dms", "Conversations"),
        ("go-conversations", "Manage conversations"),
        ("go-canvas", "Canvas"),
        ("go-files", "Files"),
    ],
    &[
        ("go-source-control", "Source Control"),
        ("go-agent-runs", "Agent runs"),
        ("go-workspace", "Workspace"),
        ("go-memory", "Memory"),
        ("go-servers", "Servers"),
        ("go-integrations", "Integrations"),
        ("go-devices", "Devices"),
        ("go-bots", "Bots"),
        ("go-eval", "Evaluation"),
        ("go-performance", "Performance"),
        ("go-me", "Me"),
    ],
    &[("go-logs", "Logs"), ("go-settings", "Settings")],
];

fn build_about_metadata() -> tauri::menu::AboutMetadata<'static> {
    AboutMetadataBuilder::new()
        .name(Some("Cognia"))
        .version(Some(env!("CARGO_PKG_VERSION")))
        .copyright(Some("© 2025–2026 AstroAir"))
        .license(Some("AGPL-3.0"))
        .website(Some("https://cognia.cn"))
        .website_label(Some("cognia.cn"))
        .build()
}

/// Build the application menu (File / Edit / View / Go / Tools / Window /
/// Help) and route menu events to the frontend as `menu://<id>` events.
///
/// On macOS the standard `App` submenu (about, services, hide, quit) is
/// inserted automatically by the predefined items used here.
///
/// The menu is what macOS shows. On Windows it only serves the accelerators and
/// stays hidden behind the in-window menu. It is built in English and relabelled
/// once the renderer knows the app's language ([`LABELS_EVENT`]).
pub fn install(app: &App) -> tauri::Result<()> {
    let handle = app.handle();

    // -------------------- File --------------------
    let new_chat = MenuItemBuilder::new("New Conversation")
        .id("new-chat")
        .accelerator("CmdOrCtrl+N")
        .build(handle)?;
    // Joining a shared conversation left the sidebar's New conversation
    // (ADR-0270 §5); the File menu and the command palette carry it.
    let join_invite = MenuItemBuilder::new("Join Conversation by Invitation…")
        .id("join-invite")
        .build(handle)?;
    let new_workflow = MenuItemBuilder::new("New Workflow")
        .id("new-workflow")
        .accelerator("CmdOrCtrl+Shift+N")
        .build(handle)?;
    let new_agent_team = MenuItemBuilder::new("New Squad")
        .id("new-agent-team")
        .build(handle)?;
    let new_agent = MenuItemBuilder::new("New Agent")
        .id("new-agent")
        .build(handle)?;
    let open_workspace = MenuItemBuilder::new("Open Workspace…")
        .id("open-workspace")
        .accelerator("CmdOrCtrl+O")
        .build(handle)?;
    let open_settings = MenuItemBuilder::new("Settings…")
        .id("open-settings")
        .accelerator("CmdOrCtrl+,")
        .build(handle)?;
    let open_logs_file = MenuItemBuilder::new("Open Logs")
        .id("open-logs")
        .accelerator("CmdOrCtrl+Shift+L")
        .build(handle)?;
    // Not the predefined item: on macOS that one ends the event loop at once,
    // and the app's cleanup could only run while the user waits.
    let quit = MenuItemBuilder::new("Quit Cognia")
        .id(QUIT_MENU_ID)
        .accelerator("CmdOrCtrl+Q")
        .build(handle)?;
    let file = SubmenuBuilder::with_id(handle, "menu-file", "File")
        .item(&new_chat)
        .item(&join_invite)
        .item(&new_workflow)
        .item(&new_agent_team)
        .item(&new_agent)
        .separator()
        .item(&open_workspace)
        .item(&open_settings)
        .item(&open_logs_file)
        .separator()
        .item(&quit)
        .build()?;

    // -------------------- Edit --------------------
    // Predefined items adapt per-platform.
    let undo = PredefinedMenuItem::undo(handle, None)?;
    let redo = PredefinedMenuItem::redo(handle, None)?;
    let cut = PredefinedMenuItem::cut(handle, None)?;
    let copy = PredefinedMenuItem::copy(handle, None)?;
    let paste = PredefinedMenuItem::paste(handle, None)?;
    let select_all = PredefinedMenuItem::select_all(handle, None)?;
    let edit = SubmenuBuilder::with_id(handle, "menu-edit", "Edit")
        .item(&undo)
        .item(&redo)
        .separator()
        .item(&cut)
        .item(&copy)
        .item(&paste)
        .item(&select_all)
        .build()?;

    // -------------------- View --------------------
    // No accelerator: the palette's chord is the app shortcut
    // `app.commandPalette.toggle` (⌘K by default, rebindable). A native
    // accelerator is taken by the OS before the webview, so it would shadow
    // the editor's own ⌘K chords and any rebinding.
    let command_palette = MenuItemBuilder::new("Command Palette…")
        .id("command-palette")
        .build(handle)?;
    let toggle_sidebar = MenuItemBuilder::new("Toggle Sidebar")
        .id("toggle-sidebar")
        .accelerator("CmdOrCtrl+B")
        .build(handle)?;
    let toggle_guild_rail = MenuItemBuilder::new("Toggle Navigation Rail")
        .id("toggle-guild-rail")
        .build(handle)?;
    // No accelerator: the chord is the app shortcut `shell.focusMode.toggle`,
    // which a terminal and a code editor keep for their quick fixes.
    let toggle_focus_mode = MenuItemBuilder::new("Focus Mode")
        .id("toggle-focus-mode")
        .build(handle)?;
    let toggle_status_bar = MenuItemBuilder::new("Toggle Status Bar")
        .id("toggle-status-bar")
        .build(handle)?;
    // The artifact dock and the terminal used to be reachable only from icon
    // buttons in the in-window title bar. macOS suppresses that menubar, so
    // once those buttons folded into the Views dropdown these were the only two
    // panels with no menu entry at all.
    let toggle_right_sidebar = MenuItemBuilder::new("Toggle Workbench")
        .id(TOGGLE_RIGHT_SIDEBAR_MENU_ID)
        .build(handle)?;
    let toggle_terminal = MenuItemBuilder::new("Toggle Terminal Panel")
        .id(TOGGLE_TERMINAL_MENU_ID)
        .build(handle)?;
    let theme_light = MenuItemBuilder::new("Light")
        .id("theme-light")
        .build(handle)?;
    let theme_dark = MenuItemBuilder::new("Dark")
        .id("theme-dark")
        .build(handle)?;
    let theme_system = MenuItemBuilder::new("System")
        .id("theme-system")
        .build(handle)?;
    let theme_submenu = SubmenuBuilder::with_id(handle, "menu-theme", "Theme")
        .item(&theme_light)
        .item(&theme_dark)
        .item(&theme_system)
        .build()?;
    let language_en = MenuItemBuilder::new("English")
        .id("language-en")
        .build(handle)?;
    let language_zh = MenuItemBuilder::new("简体中文")
        .id("language-zh-cn")
        .build(handle)?;
    let language_submenu = SubmenuBuilder::with_id(handle, "menu-language", "Language")
        .item(&language_en)
        .item(&language_zh)
        .build()?;
    let reduce_motion = MenuItemBuilder::new("Reduce Motion")
        .id("toggle-reduce-motion")
        .build(handle)?;
    let reload = MenuItemBuilder::new("Reload")
        .id("reload")
        .accelerator("CmdOrCtrl+R")
        .build(handle)?;
    // A release build has no inspector to open, so it carries neither the item
    // nor the chord.
    #[cfg(debug_assertions)]
    let toggle_devtools = MenuItemBuilder::new("Toggle Developer Tools")
        .id("toggle-devtools")
        .accelerator("CmdOrCtrl+Alt+I")
        .build(handle)?;
    // The predefined item does nothing off macOS, where F11 is the renderer's
    // (`window.fullscreen.toggle`).
    #[cfg(target_os = "macos")]
    let fullscreen = PredefinedMenuItem::fullscreen(handle, None)?;
    let view = SubmenuBuilder::with_id(handle, "menu-view", "View")
        .item(&command_palette)
        .item(&toggle_sidebar)
        .item(&toggle_right_sidebar)
        .item(&toggle_guild_rail)
        .item(&toggle_focus_mode)
        .item(&toggle_status_bar)
        .item(&toggle_terminal)
        .separator()
        .item(&theme_submenu)
        .item(&language_submenu)
        .item(&reduce_motion)
        .separator()
        .item(&reload);
    #[cfg(debug_assertions)]
    let view = view.item(&toggle_devtools);
    #[cfg(target_os = "macos")]
    let view = view.item(&fullscreen);
    let view = view.build()?;

    // -------------------- Go --------------------
    let mut go = SubmenuBuilder::with_id(handle, "menu-go", "Go");
    for (index, section) in GO_MENU_SECTIONS.iter().enumerate() {
        if index > 0 {
            go = go.separator();
        }
        for &(id, label) in section.iter() {
            go = go.item(&MenuItemBuilder::new(label).id(id).build(handle)?);
        }
    }
    let go = go.build()?;

    // -------------------- Tools --------------------
    let automation_kill = MenuItemBuilder::new("Automation Kill-Switch")
        .id("automation-kill-switch")
        .accelerator("CmdOrCtrl+Alt+K")
        .build(handle)?;
    let manage_connectors = MenuItemBuilder::new("Manage Connectors…")
        .id("manage-connectors")
        .build(handle)?;
    let manage_mcp = MenuItemBuilder::new("Manage MCP Server…")
        .id("manage-mcp-server")
        .build(handle)?;
    let plugin_devtools = MenuItemBuilder::new("Plugin DevTools")
        .id("plugin-devtools")
        .build(handle)?;
    let sidecar_restart = MenuItemBuilder::new("Restart Sidecar")
        .id("sidecar-restart")
        .build(handle)?;
    let clear_cache = MenuItemBuilder::new("Clear Cache…")
        .id("clear-cache")
        .build(handle)?;
    let tools = SubmenuBuilder::with_id(handle, "menu-tools", "Tools")
        .item(&automation_kill)
        .item(&manage_connectors)
        .item(&manage_mcp)
        .separator()
        .item(&plugin_devtools)
        .item(&sidecar_restart)
        .item(&clear_cache)
        .build()?;

    // -------------------- Window --------------------
    let minimize = PredefinedMenuItem::minimize(handle, None)?;
    let maximize = PredefinedMenuItem::maximize(handle, None)?;
    let close_window = PredefinedMenuItem::close_window(handle, None)?;
    let window_menu = SubmenuBuilder::with_id(handle, "menu-window", "Window")
        .item(&minimize)
        .item(&maximize)
        .item(&close_window)
        .build()?;

    // -------------------- Help --------------------
    let keyboard_shortcuts = MenuItemBuilder::new("Keyboard Shortcuts…")
        .id("keyboard-shortcuts")
        .build(handle)?;
    let documentation = MenuItemBuilder::new("Documentation")
        .id("documentation")
        .build(handle)?;
    let about = PredefinedMenuItem::about(
        handle,
        Some("About Cognia"),
        Some(build_about_metadata()),
    )?;
    let help = SubmenuBuilder::with_id(handle, "menu-help", "Help")
        .item(&keyboard_shortcuts)
        .separator()
        .item(&documentation)
        .item(&about)
        .build()?;

    let menu = MenuBuilder::new(handle)
        .items(&[&file, &edit, &view, &go, &tools, &window_menu, &help])
        .build()?;

    // Predefined items get ids of their own making, so they are named here as
    // the renderer names the same command (`lib/desktop/app-menu.ts`).
    let predefined: &[(&str, &dyn IsMenuItem<_>)] = &[
        ("undo", &undo),
        ("redo", &redo),
        ("cut", &cut),
        ("copy", &copy),
        ("paste", &paste),
        ("select-all", &select_all),
        ("minimize", &minimize),
        ("toggle-maximize", &maximize),
        ("close-window", &close_window),
        ("about", &about),
        #[cfg(target_os = "macos")]
        ("toggle-fullscreen", &fullscreen),
    ];
    let mut items: HashMap<String, MenuItemKind<_>> = predefined
        .iter()
        .map(|(id, item)| ((*id).to_string(), item.kind()))
        .collect();
    collect_custom_items(menu.items()?, &mut items)?;
    app.listen(LABELS_EVENT, move |event| {
        match serde_json::from_str::<HashMap<String, String>>(event.payload()) {
            Ok(labels) => apply_labels(&items, &labels),
            Err(error) => log::warn!("menu: unreadable labels: {error}"),
        }
    });

    app.set_menu(menu)?;

    // On Windows the title bar draws the menus (`title-bar-app-menu.tsx`), and
    // this one is there for its accelerators, which keep working while it is
    // hidden. Shown, a frameless window paints it as a second row of menus.
    #[cfg(windows)]
    if let Some(window) = app.get_webview_window("main") {
        window.hide_menu()?;
    }

    // Route all custom menu items through `menu://<id>` events. Predefined
    // items (cut/copy/paste/etc.) are handled by the OS directly.
    // `reload` and `toggle-devtools` are handled inline here because they
    // need direct webview access and there's no useful renderer-side
    // equivalent.
    app.on_menu_event(|app, event| {
        let id = event.id().0.as_str();
        log::info!("menu event: {id}");
        match id {
            QUIT_MENU_ID => app.exit(0),
            "reload" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.eval("window.location.reload()");
                }
            }
            "toggle-devtools" =>
            {
                #[cfg(debug_assertions)]
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_devtools_open() {
                        window.close_devtools();
                    } else {
                        window.open_devtools();
                    }
                }
            }
            _ => {
                let _ = app.emit(&format!("menu://{id}"), serde_json::Value::Null);
            }
        }
    });

    Ok(())
}

/// Every submenu and custom item under `items`, by its id.
fn collect_custom_items<R: Runtime>(
    items: Vec<MenuItemKind<R>>,
    into: &mut HashMap<String, MenuItemKind<R>>,
) -> tauri::Result<()> {
    for item in items {
        match &item {
            MenuItemKind::Submenu(submenu) => {
                collect_custom_items(submenu.items()?, into)?;
                into.insert(submenu.id().0.clone(), item);
            }
            MenuItemKind::MenuItem(custom) => {
                into.insert(custom.id().0.clone(), item);
            }
            _ => {}
        }
    }
    Ok(())
}

/// Show `labels` on the items they name. An item without a label keeps its text,
/// which is English until the renderer has loaded.
fn apply_labels<R: Runtime>(
    items: &HashMap<String, MenuItemKind<R>>,
    labels: &HashMap<String, String>,
) {
    for (id, label) in labels {
        let Some(item) = items.get(id).filter(|_| !label.trim().is_empty()) else {
            continue;
        };
        // A single `&` marks a mnemonic.
        let text = label.replace('&', "&&");
        let result = match item {
            MenuItemKind::Submenu(item) => item.set_text(text),
            MenuItemKind::MenuItem(item) => item.set_text(text),
            MenuItemKind::Predefined(item) => item.set_text(text),
            MenuItemKind::Check(item) => item.set_text(text),
            MenuItemKind::Icon(item) => item.set_text(text),
        };
        if let Err(error) = result {
            log::warn!("menu: could not relabel {id}: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{GO_MENU_SECTIONS, TOGGLE_RIGHT_SIDEBAR_MENU_ID, TOGGLE_TERMINAL_MENU_ID};
    use std::collections::BTreeSet;

    fn go_menu_items() -> impl Iterator<Item = &'static super::GoMenuItem> {
        GO_MENU_SECTIONS.iter().flat_map(|section| section.iter())
    }

    #[test]
    fn go_menu_ids_are_exactly_the_registered_go_ids() {
        let mut table_ids = BTreeSet::new();
        for (id, _) in go_menu_items() {
            assert!(table_ids.insert(*id), "duplicate Go menu id: {id}");
        }
        let registered: BTreeSet<&str> = crate::commands::MENU_IDS
            .iter()
            .copied()
            .filter(|id| id.starts_with("go-"))
            .collect();
        assert_eq!(table_ids, registered);
    }

    /// No Go item may carry an accelerator: a native `CmdOrCtrl+<digit>`
    /// swallows the key before the webview, which is how the old ⌘1–⌘8
    /// shadowed the workbench's ⌘1–⌘7. The only place a Go item could get
    /// one is this module's Go builder, so pin that the builder never calls
    /// `.accelerator(` between the Go header and the Tools header.
    #[test]
    fn go_menu_items_carry_no_accelerator() {
        let source = include_str!("menu.rs");
        let go_start = source
            .find("// -------------------- Go --------------------")
            .expect("Go builder header");
        let tools_start = source
            .find("// -------------------- Tools --------------------")
            .expect("Tools builder header");
        assert!(go_start < tools_start);
        let go_builder = &source[go_start..tools_start];
        assert!(
            !go_builder.contains(".accelerator("),
            "the Go menu must not bind accelerators"
        );
    }

    #[test]
    fn go_menu_sections_and_labels_are_non_empty() {
        for section in GO_MENU_SECTIONS {
            assert!(!section.is_empty(), "empty Go menu section");
        }
        for (id, label) in go_menu_items() {
            assert!(!label.trim().is_empty(), "Go menu item {id} has no label");
        }
    }

    /// The palette lives once, under View, and binds no native accelerator:
    /// its chord is the app shortcut `app.commandPalette.toggle` (⌘K), which
    /// a native accelerator would take from the webview before it is seen.
    #[test]
    fn command_palette_is_built_once_without_accelerator() {
        let source = include_str!("menu.rs");
        let builders = &source[..source.find("#[cfg(test)]").expect("test module")];
        let id = ".id(\"command-palette\")";
        assert_eq!(builders.matches(id).count(), 1, "one Command Palette item");
        let at = builders.find(id).expect("Command Palette builder");
        let chain = &builders[at..];
        let chain = &chain[..chain.find(".build(handle)").expect("builder end")];
        assert!(
            !chain.contains(".accelerator("),
            "the Command Palette item must not bind an accelerator"
        );
    }

    /// The inspector item, its handler and its id in `MENU_IDS` share one
    /// condition: this test build has all three, a release build none.
    #[test]
    fn the_devtools_item_is_a_debug_build_only() {
        let source = include_str!("menu.rs");
        let builders = &source[..source.find("#[cfg(test)]").expect("test module")];
        let item = builders
            .find("let toggle_devtools = ")
            .expect("DevTools item");
        assert!(builders[..item]
            .trim_end()
            .ends_with("#[cfg(debug_assertions)]"));
        let ids = include_str!("commands.rs");
        let id = ids.find("\"toggle-devtools\",").expect("DevTools id");
        assert!(ids[..id].trim_end().ends_with("#[cfg(debug_assertions)]"));
        assert!(crate::commands::MENU_IDS.contains(&"toggle-devtools"));
    }

    #[test]
    fn new_view_items_use_registered_menu_ids() {
        assert!(crate::commands::MENU_IDS.contains(&TOGGLE_RIGHT_SIDEBAR_MENU_ID));
        assert!(crate::commands::MENU_IDS.contains(&TOGGLE_TERMINAL_MENU_ID));
    }

    #[test]
    fn about_metadata_includes_license_copyright_and_website() {
        let meta = super::build_about_metadata();
        assert_eq!(meta.name.as_deref(), Some("Cognia"));
        assert_eq!(meta.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert_eq!(meta.license.as_deref(), Some("AGPL-3.0"));
        assert!(meta.copyright.as_deref().unwrap_or("").contains("AstroAir"));
        assert_eq!(meta.website.as_deref(), Some("https://cognia.cn"));
        assert_eq!(meta.website_label.as_deref(), Some("cognia.cn"));
    }
}
